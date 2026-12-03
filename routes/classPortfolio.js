/**
 * Class Portfolio — teacher-posted photos/videos with a caption, optional
 * student tags, likes and comments, scoped to one grade+section. See
 * server/sql/class_portfolio.sql for the schema and services/classAccess.js
 * for the homeroom-teacher / reader authorization rules.
 */
const express = require('express');
const { createHmac, timingSafeEqual, randomUUID } = require('crypto');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const router = express.Router();
const supabase = require('../services/supabase');
const { requireHomeroomTeacher, getUserContext, canViewClass, teacherClassRole } = require('../services/classAccess');
const { notifyClassPost, clearClassPostNotifications } = require('../services/classPostNotifications');
const { verifyIdToken } = require('../services/firebaseToken');
const { readAttachment } = require('../services/classFeedAttachment');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const maxMb = Math.min(100, Math.max(1, Number(process.env.CLASS_FEED_MAX_FILE_MB) || 50));
const MAX_FILE_SIZE = Math.floor(maxMb * 1024 * 1024);
const visibilityOptions = new Set(['class', 'school', 'private', 'parents', 'targeted']);
const postKinds = new Set(['activity', 'announcement', 'project', 'skill', 'achievement', 'general']);
const audienceModes = new Set(['class', 'parents', 'targeted']);

router.use(async (req, res, next) => {
  const match = /^Bearer (\S+)$/i.exec(req.get('authorization') || '');
  if (!match) return res.status(401).json({ error: 'Sign in required' });
  let identity;
  try { identity = await verifyIdToken(match[1]); }
  catch { return res.status(401).json({ error: 'Sign in required' }); }
  try {
    const user = await getUserContext(identity.email);
    if (!user) return res.status(401).json({ error: 'Sign in required' });
    if (user.status === 'archived') return res.status(403).json({ error: 'Class Feed access is unavailable for this account.' });
    req.portfolioUser = user;
    res.set('Cache-Control', 'private, no-store');
    next();
  } catch {
    res.status(500).json({ error: 'Could not verify your account' });
  }
});

async function linkedClassStudents(user, grade, section) {
    const { data, error } = await supabase.from('parent_children')
      .select('child_id,users!parent_children_child_id_fkey(school_id,grade,section,status)').eq('parent_email', user.email);
    if (error) throw error;
    return (data || []).filter(({ users: student }) => student?.school_id === user.school_id
      && student.grade === grade && (student.section || '') === (section || '') && student.status !== 'archived')
      .map(row => row.child_id);
}

async function canReadClass(user, grade, section) {
  if (user.role === 'parent') return (await linkedClassStudents(user, grade, section)).length > 0;
  if (user.role !== 'teacher') return canViewClass(user, user.school_id, grade, section);
  // Home Class teacher, or a subject teacher of the class (Teaching Class or timetable period).
  return (await teacherClassRole(user, grade, section)).allowed;
}

async function canReadPost(user, post, scope) {
  if (!user.school_id || user.school_id !== post.school_id || post.status === 'archived') return false;
  if (post.status !== 'published' || post.visibility === 'private') return user.email === post.created_by;
  if (post.visibility === 'school') return ['teacher', 'school_admin'].includes(user.role);
  const staff = ['teacher', 'school_admin'].includes(user.role);
  if (post.visibility === 'parents' && !staff && user.role !== 'parent') return false;
  if (post.visibility === 'targeted' && !staff) {
    const ids = post.audience_student_ids || [];
    if (user.role === 'parent') {
      const linked = scope?.linked ?? await linkedClassStudents(user, post.grade, post.section);
      return linked.some(id => ids.includes(id));
    }
    if (user.role !== 'student' || !ids.includes(user.id)) return false;
  }
  return scope?.allowed ?? canReadClass(user, post.grade, post.section);
}

async function readPost(req, res, next) {
  try {
    const { data, error } = await supabase.from('class_portfolio_posts').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!data || !(await canReadPost(req.portfolioUser, data))) return res.status(404).json({ error: 'Post not found' });
    req.portfolioPost = data;
    next();
  } catch {
    res.status(500).json({ error: 'Could not load this post' });
  }
}

async function classWriter(req, res, next) {
  const { grade, section } = req.query;
  const user = req.portfolioUser;
  if (user.role !== 'teacher' || !user.school_id || typeof grade !== 'string') return res.status(403).json({ error: 'Class teacher access required' });
  try {
    const scope = await requireHomeroomTeacher(user.email, user.school_id, grade, section);
    if (!scope.ok) return res.status(scope.statusCode).json({ error: scope.error });
    next();
  } catch {
    res.status(500).json({ error: 'Could not check class access' });
  }
}

function mediaSignature(media, user, grade, section) {
  return createHmac('sha256', process.env.CLOUDINARY_API_SECRET)
    .update(JSON.stringify([user.id, grade, section || '', media.storage_key, media.file_format, media.file_type, media.file_name, media.file_size]))
    .digest('hex');
}

function mediaUrl(media) {
  const file = media.file_type === 'file';
  const resourceType = file ? 'raw' : media.file_type === 'audio' ? 'video' : media.file_type;
  return cloudinary.utils.private_download_url(media.storage_key, file ? undefined : media.file_format, {
    resource_type: resourceType, type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 900,
    ...(file ? { attachment: true } : {}),
  });
}
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
});

// POST /class-portfolio/upload — multipart 'file' → Cloudinary.
router.post('/upload', classWriter, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Files must be ${maxMb} MB or smaller.` : 'Could not read the upload.' });
    next();
  });
}, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const format = readAttachment(req.file);
    if (!format) return res.status(415).json({ error: 'Unsupported file or file contents do not match its extension.' });
    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({
        resource_type: format.resourceType, type: 'authenticated',
        public_id: `aivorah/class_portfolio/${randomUUID()}${format.type === 'file' ? `.${format.ext}` : ''}`,
      }, (error, result) => error ? reject(error) : resolve(result));
      stream.end(req.file.buffer);
    });
    const media = {
      storage_key: result.public_id, file_format: result.format || format.ext, file_type: format.type,
      file_name: req.file.originalname, file_size: req.file.size,
    };
    res.json({
      url: mediaUrl(media),
      name: req.file.originalname,
      size: req.file.size,
      type: format.type,
      storageKey: media.storage_key,
      format: media.file_format,
      signature: mediaSignature(media, req.portfolioUser, req.query.grade, req.query.section),
    });
  } catch (err) {
    console.error('[class-portfolio/upload]', err.message);
    res.status(500).json({ error: 'Could not upload the file. Please try again.' });
  }
});

async function fetchNames(emails) {
  const distinct = [...new Set(emails.filter(Boolean))];
  if (!distinct.length) return new Map();
  const { data } = await supabase.from('users').select('email, name').in('email', distinct);
  return new Map((data || []).map((u) => [u.email, u.name]));
}

async function fetchStudentNames(ids) {
  const distinct = [...new Set(ids.filter(Boolean))];
  if (!distinct.length) return new Map();
  const { data } = await supabase.from('users').select('id, name').in('id', distinct);
  return new Map((data || []).map((u) => [u.id, u.name]));
}

async function readableReferences(ids, viewer, grade, section, scope) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data, error } = await supabase.from('class_portfolio_posts')
    .select('id,school_id,grade,section,status,visibility,created_by,created_at,title,caption,audience_student_ids')
    .eq('school_id', viewer.school_id).eq('grade', grade).eq('section', section || '').in('id', unique);
  if (error) throw error;
  const refs = await Promise.all((data || []).map(async post => {
    if (post.status !== 'published' || !(await canReadPost(viewer, post, scope))) return null;
    return [post.id, { id: post.id, caption: (post.title || post.caption || 'Class post').slice(0, 160), createdAt: post.created_at }];
  }));
  return new Map(refs.filter(Boolean));
}

async function serializePosts(posts, viewer, scope) {
  const ids = posts.map((p) => p.id);
  if (!ids.length) return [];

  const [{ data: attachments }, { data: tags }, { data: likes }, { data: comments }] = await Promise.all([
    supabase.from('class_portfolio_attachments').select('*').in('post_id', ids).order('position'),
    supabase.from('class_portfolio_tags').select('*').in('post_id', ids),
    supabase.from('class_portfolio_likes').select('post_id, user_id').in('post_id', ids),
    supabase.from('class_portfolio_comments').select('post_id').in('post_id', ids),
  ]);

  const folderIds = posts.map(p => p.folder_id).filter(Boolean);
  let folderMap = new Map();
  if (folderIds.length > 0) {
    const { data: folders } = await supabase.from('class_portfolio_folders').select('id, name, color').in('id', folderIds);
    folderMap = new Map((folders || []).map(f => [f.id, f]));
  }

  const nameMap = await fetchNames(posts.map((p) => p.created_by));
  const studentNameMap = await fetchStudentNames((tags || []).map((t) => t.student_id));
  const references = await readableReferences(posts.map(p => p.referenced_post_id), viewer, posts[0].grade, posts[0].section, scope);

  const attByPost = groupBy(attachments || [], 'post_id');
  const tagsByPost = groupBy(tags || [], 'post_id');
  const likesByPost = groupBy(likes || [], 'post_id');
  const commentsByPost = groupBy(comments || [], 'post_id');

  return posts.map((p) => ({
    id: p.id,
    grade: p.grade,
    section: p.section,
    caption: p.caption,
    title: p.title || '',
    pinned: !!p.pinned,
    audienceStudentIds: p.created_by === viewer.email ? p.audience_student_ids || [] : undefined,
    reference: references.get(p.referenced_post_id) || null,
    status: p.status,
    visibility: p.visibility || 'class',
    kind: p.kind || 'activity',
    learningOutcomes: p.learning_outcomes || [],
    createdBy: p.created_by,
    createdByName: nameMap.get(p.created_by) || null,
    createdAt: p.created_at,
    attachments: (attByPost.get(p.id) || []).map((a) => ({
      id: a.id, url: a.storage_key ? mediaUrl(a) : a.url, type: a.file_type, name: a.file_name, size: a.file_size,
    })),
    tags: (tagsByPost.get(p.id) || []).map((t) => ({
      studentId: t.student_id, studentName: studentNameMap.get(t.student_id) || null,
    })),
    likeCount: (likesByPost.get(p.id) || []).length,
    isLiked: (likesByPost.get(p.id) || []).some((l) => l.user_id === viewer.id),
    commentCount: (commentsByPost.get(p.id) || []).length,
    folderId: p.folder_id || null,
    folderName: folderMap.get(p.folder_id)?.name || null,
    folderColor: folderMap.get(p.folder_id)?.color || null,
  }));
}

function groupBy(rows, key) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r[key])) map.set(r[key], []);
    map.get(r[key]).push(r);
  }
  return map;
}

function classRoster(schoolId, grade, section) {
  const query = supabase.from('users').select('id,name,curriculum')
    .eq('school_id', schoolId).eq('role', 'student').eq('grade', grade).neq('status', 'archived');
  return section ? query.eq('section', section) : query.or('section.is.null,section.eq.');
}

// Read the class workspace: its Home Class teacher or one of its subject
// teachers. req.classRole says which (the screen hides homeroom-only actions;
// the write routes check again on the server).
async function classReader(req, res, next) {
  const { grade, section } = req.query;
  const user = req.portfolioUser;
  if (user.role !== 'teacher' || !user.school_id || typeof grade !== 'string') return res.status(403).json({ error: 'Class teacher access required' });
  try {
    const role = await teacherClassRole(user, grade, section);
    if (!role.allowed) return res.status(403).json({ error: 'You are not a teacher of this class' });
    req.classRole = role;
    next();
  } catch {
    res.status(500).json({ error: 'Could not check class access' });
  }
}

router.get('/workspace', classReader, async (req, res) => {
  const { grade, section } = req.query;
  const user = req.portfolioUser;
  try {
    const { data: students, error } = await classRoster(user.school_id, grade, section).order('name');
    if (error) throw error;
    const ids = (students || []).map((student) => student.id);
    const assignments = () => supabase.from('assignments')
      .select('id,title,due_date,status,student_id,success_criteria,atl_skill')
      .eq('created_by_id', user.id);
    const today = new Date().toISOString().slice(0, 10);
    const [classAssignments, directAssignments, eventResult, school] = await Promise.all([
      assignments().is('student_id', null).eq('grade', grade),
      ids.length ? assignments().in('student_id', ids) : { data: [] },
      ids.length ? supabase.from('schedule_events').select('id,title,event_date,start_time,type,assignment_id')
        .eq('created_by_id', user.id).in('student_id', ids).gte('event_date', today).order('event_date').limit(20)
        : { data: [] },
      supabase.from('schools').select('academic_year').eq('id', user.school_id).maybeSingle(),
    ]);
    if (classAssignments.error) throw classAssignments.error;
    if (directAssignments.error) throw directAssignments.error;
    if (eventResult.error) throw eventResult.error;
    if (school.error) throw school.error;
    const items = [...(classAssignments.data || []), ...(directAssignments.data || [])];
    const upcoming = [
      ...(eventResult.data || []).filter((event) => !event.assignment_id).map((event) => ({
        id: event.id, title: event.title, date: event.event_date, time: event.start_time, type: 'event',
      })),
      ...items.filter((item) => item.status !== 'completed' && item.due_date >= today).map((item) => ({
        id: item.id, title: item.title, date: item.due_date, type: 'assignment',
      })),
    ].sort((left, right) => left.date.localeCompare(right.date) || (left.time || '').localeCompare(right.time || ''));
    res.json({
      role: { homeClass: req.classRole.home, subjects: req.classRole.subjects },
      students: students || [],
      academicYear: school.data?.academic_year || null,
      assignmentCount: items.length,
      completedAssignments: items.filter((item) => item.status === 'completed').length,
      learningOutcomes: [...new Set(items.flatMap((item) => item.success_criteria || []).filter(Boolean))].sort(),
      skills: [...new Set(items.map((item) => item.atl_skill).filter(Boolean))].sort(),
      upcoming,
    });
  } catch (err) {
    console.error('[GET /class-portfolio/workspace]', err.message);
    res.status(500).json({ error: 'Could not load class activity.' });
  }
});

// GET /class-portfolio/posts?grade=&section=
router.get('/posts', async (req, res) => {
  const { grade, section } = req.query;
  if (!grade) return res.status(400).json({ error: 'grade required' });
  try {
    const userCtx = req.portfolioUser;
    if (!userCtx.school_id) return res.json({ posts: [] });
    const linked = userCtx.role === 'parent' ? await linkedClassStudents(userCtx, grade, section) : null;
    const allowed = linked ? linked.length > 0 : await canReadClass(userCtx, grade, section);
    const staff = ['teacher', 'school_admin'].includes(userCtx.role);
    if (!allowed && !staff) return res.status(403).json({ error: 'Not authorized to view this class' });

    const query = supabase
      .from('class_portfolio_posts')
      .select('*')
      .eq('school_id', userCtx.school_id)
      .eq('grade', grade)
      .eq('section', section || '')
      .order('created_at', { ascending: false });
    const { data: posts, error } = await query;
    if (error) throw error;
    const scope = { allowed, linked };
    const visibility = await Promise.all((posts || []).map(post => canReadPost(userCtx, post, scope)));
    const visible = (posts || []).filter((_post, index) => visibility[index]);
    res.json({ posts: await serializePosts(visible, userCtx, scope) });
  } catch (err) {
    console.error('[GET /class-portfolio/posts] error:', err.message);
    res.status(500).json({ error: 'Failed to load posts' });
  }
});

// Create a post or update an existing draft with the verified teacher's class.
async function savePost(req, res) {
  const {
    grade, section = '', caption = '', title = '', status = 'draft', attachments = [], studentIds = [],
    folderId = null, visibility = 'class', kind = 'activity', learningOutcomes = [], audienceStudentIds = [],
    referencedPostId = null,
  } = req.body || {};
  const { email: teacherEmail, school_id: schoolId, role } = req.portfolioUser;
  if (role !== 'teacher' || !schoolId) return res.status(403).json({ error: 'Class teacher access required' });
  if (typeof grade !== 'string' || !grade.trim() || typeof section !== 'string'
    || typeof caption !== 'string' || caption.length > 8000
    || typeof title !== 'string' || title.trim().length > 160
    || (!caption.trim() && !attachments?.length && !(status === 'draft' && title.trim()))
    || (referencedPostId !== null && (typeof referencedPostId !== 'string' || !referencedPostId || referencedPostId.length > 64))
    || !['draft', 'published'].includes(status) || !visibilityOptions.has(visibility) || !postKinds.has(kind)
    || !Array.isArray(attachments) || attachments.length > 10
    || !Array.isArray(studentIds) || studentIds.length > 200 || studentIds.some((id) => typeof id !== 'string')
    || !Array.isArray(audienceStudentIds) || audienceStudentIds.length > 200 || audienceStudentIds.some(id => typeof id !== 'string')
    || (visibility === 'targeted' && status === 'published' && !audienceStudentIds.length)
    || !Array.isArray(learningOutcomes) || learningOutcomes.length > 20
    || learningOutcomes.some((outcome) => typeof outcome !== 'string' || outcome.trim().length > 160)
    || (folderId !== null && typeof folderId !== 'string')) {
    return res.status(400).json({ error: 'Check the caption, tags and attachments before saving.' });
  }
  try {
    const scopeCheck = await requireHomeroomTeacher(teacherEmail, schoolId, grade, section);
    if (!scopeCheck.ok) return res.status(scopeCheck.statusCode).json({ error: scopeCheck.error });
    const draftId = req.params.id;
    const priorMedia = new Map();
    if (draftId) {
      const { data: draft, error } = await supabase.from('class_portfolio_posts').select('id').eq('id', draftId)
        .eq('status', 'draft').eq('created_by', teacherEmail).eq('school_id', schoolId)
        .eq('grade', grade).eq('section', section).maybeSingle();
      if (error) throw error;
      if (!draft) return res.status(404).json({ error: 'Draft not found' });
      const result = await supabase.from('class_portfolio_attachments').select('*').eq('post_id', draftId);
      if (result.error) throw result.error;
      for (const item of result.data || []) priorMedia.set(item.id, item);
    }

    const ids = [...new Set(studentIds)];
    const audience = visibility === 'targeted' ? [...new Set(audienceStudentIds)] : [];
    const rosterIds = [...new Set([...ids, ...audience])];
    if (rosterIds.length) {
      const { data, error } = await classRoster(schoolId, grade, section).in('id', rosterIds);
      if (error) throw error;
      if (data?.length !== rosterIds.length) return res.status(400).json({ error: 'Select students from this class.' });
    }
    if (referencedPostId && !(await readableReferences([referencedPostId], req.portfolioUser, grade, section)).has(referencedPostId)) {
      return res.status(404).json({ error: 'The referenced post is unavailable.' });
    }
    if (folderId) {
      const { data, error } = await supabase.from('class_portfolio_folders').select('id')
        .eq('id', folderId).eq('school_id', schoolId).eq('grade', grade).eq('section', section).maybeSingle();
      if (error) throw error;
      if (!data) return res.status(400).json({ error: 'Select a folder from this class.' });
    }

    const media = [];
    const retained = new Set();
    for (const a of attachments) {
      if (a && typeof a.id === 'string' && priorMedia.has(a.id) && !retained.has(a.id)) {
        if (['parents', 'targeted', 'private'].includes(visibility) && !priorMedia.get(a.id).storage_key) {
          return res.status(400).json({ error: 'Remove and re-upload older attachments to use restricted visibility.' });
        }
        media.push({ ...priorMedia.get(a.id), position: media.length });
        retained.add(a.id);
        continue;
      }
      if (!a || typeof a.storageKey !== 'string' || typeof a.format !== 'string'
        || typeof a.name !== 'string' || !['image', 'video', 'audio', 'file'].includes(a.type) || !Number.isInteger(a.size)
        || typeof a.signature !== 'string' || !/^[a-f0-9]{64}$/.test(a.signature)) {
        return res.status(400).json({ error: 'Upload each attachment from this class before saving.' });
      }
      const row = {
        storage_key: a.storageKey, file_format: a.format, file_type: a.type,
        file_name: a.name, file_size: a.size, position: media.length,
      };
      const expected = mediaSignature(row, req.portfolioUser, grade, section);
      if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(a.signature, 'hex'))) {
        return res.status(400).json({ error: 'Upload each attachment from this class before saving.' });
      }
      media.push(row);
    }

    const { data: post, error } = await supabase.rpc('save_class_portfolio_post', {
      post_data: {
        school_id: schoolId,
        grade,
        section,
        caption: caption.trim(),
        title: title.trim(),
        audience_student_ids: audience,
        referenced_post_id: referencedPostId,
        status,
        created_by: teacherEmail,
        folder_id: folderId,
        visibility,
        kind,
        learning_outcomes: [...new Set(learningOutcomes.map((label) => label.trim()).filter(Boolean))],
      },
      media,
      tags: ids,
      draft_id: draftId || null,
    });
    if (error) throw error;
    if (!post?.id) return res.status(409).json({ error: 'This draft has already been published or deleted.' });

    if (post.status === 'published' && audienceModes.has(visibility)) await notifyClassPost(post);

    const [serialized] = await serializePosts([post], req.portfolioUser);
    res.status(draftId ? 200 : 201).json(serialized);
  } catch (err) {
    console.error('[POST /class-portfolio/posts] error:', err.message);
    res.status(500).json({ error: 'Failed to save post' });
  }
}

router.post('/posts', savePost);
router.put('/posts/:id', savePost);
router.get('/posts/:id', readPost, async (req, res) => {
  try {
    const [post] = await serializePosts([req.portfolioPost], req.portfolioUser);
    res.json(post);
  } catch {
    res.status(500).json({ error: 'Could not load this post.' });
  }
});

router.patch('/posts/:id/options', readPost, async (req, res) => {
  const { studentIds, pinned } = req.body || {};
  const post = req.portfolioPost;
  const user = req.portfolioUser;
  if (user.role !== 'teacher' || post.created_by !== user.email || post.status !== 'published') {
    return res.status(403).json({ error: 'Only the author can update this post.' });
  }
  if ((studentIds === undefined && pinned === undefined)
    || (pinned !== undefined && typeof pinned !== 'boolean')
    || (studentIds !== undefined && (!Array.isArray(studentIds) || studentIds.length > 200 || studentIds.some(id => typeof id !== 'string')))) {
    return res.status(400).json({ error: 'Check the selected tags.' });
  }
  try {
    const access = await requireHomeroomTeacher(user.email, post.school_id, post.grade, post.section);
    if (!access.ok) return res.status(access.statusCode).json({ error: access.error });
    const ids = studentIds === undefined ? null : [...new Set(studentIds)];
    if (ids?.length) {
      const { data, error } = await classRoster(post.school_id, post.grade, post.section).in('id', ids);
      if (error) throw error;
      if (data?.length !== ids.length) return res.status(400).json({ error: 'Select students from this class.' });
    }
    const { data, error } = await supabase.rpc('update_class_portfolio_post_options', {
      post_id_arg: post.id, school_id_arg: post.school_id, author_arg: user.email,
      tags_arg: ids, pinned_arg: pinned ?? null,
    });
    if (error) throw error;
    if (!data) return res.status(409).json({ error: 'The post is no longer available.' });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Could not update this post.' });
  }
});

// POST /class-portfolio/posts/:id/publish
router.post('/posts/:id/publish', async (req, res) => {
  try {
    const { data: post } = await supabase.from('class_portfolio_posts').select('*').eq('id', req.params.id).maybeSingle();
    const user = req.portfolioUser;
    if (!post || user.school_id !== post.school_id || user.email !== post.created_by) return res.status(404).json({ error: 'Not found' });
    const scopeCheck = await requireHomeroomTeacher(user.email, post.school_id, post.grade, post.section);
    if (!scopeCheck.ok) return res.status(scopeCheck.statusCode).json({ error: scopeCheck.error });

    if (post.status !== 'draft') return res.status(409).json({ error: 'Only drafts can be published.' });
    if (post.visibility === 'targeted' && !post.audience_student_ids?.length) {
      return res.status(400).json({ error: 'Select at least one recipient before publishing.' });
    }
    const { data: published, error } = await supabase.from('class_portfolio_posts')
      .update({ status: 'published', updated_at: new Date().toISOString() })
      .eq('id', post.id).eq('status', 'draft').select('id').maybeSingle();
    if (error) throw error;

    if (published && audienceModes.has(post.visibility || 'class')) await notifyClassPost({ ...post, status: 'published' });

    res.json({ ok: true });
  } catch (err) {
    console.error('[POST /class-portfolio/posts/:id/publish] error:', err.message);
    res.status(500).json({ error: 'Failed to publish' });
  }
});

// DELETE /class-portfolio/posts/:id
router.delete('/posts/:id', async (req, res) => {
  const user = req.portfolioUser;
  try {
    const { data: post } = await supabase.from('class_portfolio_posts').select('*').eq('id', req.params.id).maybeSingle();
    if (!post || user.school_id !== post.school_id || (post.visibility === 'private' && user.email !== post.created_by)) return res.status(404).json({ error: 'Post not found' });
    const scopeCheck = await requireHomeroomTeacher(user.email, post.school_id, post.grade, post.section);
    if (!scopeCheck.ok) return res.status(scopeCheck.statusCode).json({ error: scopeCheck.error });

    const { error } = await supabase.from('class_portfolio_posts').delete().eq('id', post.id);
    if (error) throw error;
    await clearClassPostNotifications(post.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('[DELETE /class-portfolio/posts/:id] error:', err.message);
    res.status(500).json({ error: 'Failed to delete post' });
  }
});

// POST /class-portfolio/posts/:id/like — toggles.
router.post('/posts/:id/like', readPost, async (req, res) => {
  try {
    const userCtx = req.portfolioUser;

    const { data: existing, error } = await supabase
      .from('class_portfolio_likes').select('*').eq('post_id', req.params.id).eq('user_id', userCtx.id).maybeSingle();
    if (error) throw error;
    const result = existing
      ? await supabase.from('class_portfolio_likes').delete().eq('post_id', req.params.id).eq('user_id', userCtx.id)
      : await supabase.from('class_portfolio_likes').upsert({ post_id: req.params.id, user_id: userCtx.id }, { ignoreDuplicates: true });
    if (result.error) throw result.error;
    res.json({ liked: !existing });
  } catch (err) {
    console.error('[POST /class-portfolio/posts/:id/like] error:', err.message);
    res.status(500).json({ error: 'Failed to update like' });
  }
});

// GET /class-portfolio/posts/:id/comments
router.get('/posts/:id/comments', readPost, async (req, res) => {
  try {
    const { data: comments, error } = await supabase
      .from('class_portfolio_comments').select('*').eq('post_id', req.params.id).order('created_at');
    if (error) throw error;
    const nameMap = await fetchStudentNames((comments || []).map((c) => c.user_id));
    const { grade, section } = req.portfolioPost;
    const references = await readableReferences((comments || []).map(c => c.referenced_post_id), req.portfolioUser, grade, section);
    res.json((comments || []).map((c) => ({
      id: c.id, body: c.body, createdAt: c.created_at, userId: c.user_id, userName: nameMap.get(c.user_id) || null,
      replyTo: c.reply_to || null, reference: references.get(c.referenced_post_id) || null,
    })));
  } catch (err) {
    console.error('[GET /class-portfolio/posts/:id/comments] error:', err.message);
    res.status(500).json({ error: 'Failed to load comments' });
  }
});

// POST /class-portfolio/posts/:id/comments { body }
router.post('/posts/:id/comments', readPost, async (req, res) => {
  const { body, replyTo = null, referencedPostId = null } = req.body || {};
  if (typeof body !== 'string' || !body.trim() || body.length > 3000) return res.status(400).json({ error: 'Enter a comment under 3,000 characters.' });
  if ([replyTo, referencedPostId].some(id => id !== null && (typeof id !== 'string' || !id || id.length > 64))) {
    return res.status(400).json({ error: 'Invalid reply reference.' });
  }
  try {
    const userCtx = req.portfolioUser;
    if (userCtx.role !== 'parent' && userCtx.role !== 'teacher' && userCtx.role !== 'school_admin') {
      return res.status(403).json({ error: 'Only parents and teachers can comment' });
    }
    if (replyTo) {
      const { data, error } = await supabase.from('class_portfolio_comments').select('id')
        .eq('post_id', req.params.id).eq('id', replyTo).maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'Reply not found on this post.' });
    }
    const { grade, section } = req.portfolioPost;
    const references = await readableReferences([referencedPostId], userCtx, grade, section);
    if (referencedPostId && !references.has(referencedPostId)) return res.status(404).json({ error: 'The referenced post is unavailable.' });
    const { data: comment, error } = await supabase
      .from('class_portfolio_comments')
      .insert({ post_id: req.params.id, user_id: userCtx.id, body: body.trim(), reply_to: replyTo, referenced_post_id: referencedPostId })
      .select('*').single();
    if (error) throw error;
    res.status(201).json({
      id: comment.id, body: comment.body, createdAt: comment.created_at, userId: comment.user_id,
      replyTo, reference: references.get(referencedPostId) || null,
    });
  } catch (err) {
    console.error('[POST /class-portfolio/posts/:id/comments] error:', err.message);
    res.status(500).json({ error: 'Failed to add comment' });
  }
});

// GET /class-portfolio/folders?grade=&section=
router.get('/folders', async (req, res) => {
  const { grade, section } = req.query;
  if (!grade) return res.status(400).json({ error: 'grade required' });
  try {
    const userCtx = req.portfolioUser;
    if (!userCtx.school_id) return res.json([]);
    if (!(await canReadClass(userCtx, grade, section))) {
      if (userCtx.role === 'teacher') return res.json([]);
      return res.status(403).json({ error: 'Not authorized to view this class' });
    }

    const { data: folders, error } = await supabase
      .from('class_portfolio_folders')
      .select('*')
      .eq('school_id', userCtx.school_id)
      .eq('grade', grade)
      .eq('section', section || '');
    if (error) throw error;
    res.json(folders || []);
  } catch (err) {
    console.error('[GET /class-portfolio/folders] error:', err.message);
    res.status(500).json({ error: 'Failed to load folders' });
  }
});

// POST /class-portfolio/folders
// { grade, section, name, color? }
router.post('/folders', async (req, res) => {
  const { grade, section, name, color } = req.body || {};
  const teacherCtx = req.portfolioUser;
  const teacherEmail = teacherCtx.email;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) return res.status(400).json({ error: 'Enter a folder name up to 100 characters.' });
  try {
    if (teacherCtx.role !== 'teacher' || !teacherCtx.school_id) return res.status(403).json({ error: 'Class teacher access required' });

    const scopeCheck = await requireHomeroomTeacher(teacherEmail, teacherCtx.school_id, grade, section);
    if (!scopeCheck.ok) return res.status(scopeCheck.statusCode).json({ error: scopeCheck.error });

    const { data: folder, error } = await supabase
      .from('class_portfolio_folders')
      .insert({
        school_id: teacherCtx.school_id,
        grade,
        section: section || '',
        name: name.trim(),
        color: typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : '#0d9488',
        created_by: String(teacherEmail).toLowerCase().trim(),
      })
      .select('*').single();
    if (error) throw error;
    res.status(201).json(folder);
  } catch (err) {
    console.error('[POST /class-portfolio/folders] error:', err.message);
    res.status(500).json({ error: 'Failed to create folder' });
  }
});

// PUT /class-portfolio/folders/:id
// { name }
router.put('/folders/:id', async (req, res) => {
  const { name } = req.body || {};
  const user = req.portfolioUser;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) return res.status(400).json({ error: 'Enter a folder name up to 100 characters.' });
  try {
    const { data: folder } = await supabase.from('class_portfolio_folders').select('*').eq('id', req.params.id).maybeSingle();
    if (!folder || user.school_id !== folder.school_id) return res.status(404).json({ error: 'Folder not found' });

    const scopeCheck = await requireHomeroomTeacher(user.email, folder.school_id, folder.grade, folder.section);
    if (!scopeCheck.ok) return res.status(scopeCheck.statusCode).json({ error: scopeCheck.error });

    const { data: updated, error } = await supabase
      .from('class_portfolio_folders')
      .update({ name: name.trim() })
      .eq('id', folder.id)
      .select('*').single();
    if (error) throw error;
    res.json(updated);
  } catch (err) {
    console.error('[PUT /class-portfolio/folders/:id] error:', err.message);
    res.status(500).json({ error: 'Failed to update folder' });
  }
});

// DELETE /class-portfolio/folders/:id
router.delete('/folders/:id', async (req, res) => {
  const user = req.portfolioUser;
  try {
    const { data: folder } = await supabase.from('class_portfolio_folders').select('*').eq('id', req.params.id).maybeSingle();
    if (!folder || user.school_id !== folder.school_id) return res.status(404).json({ error: 'Folder not found' });

    const scopeCheck = await requireHomeroomTeacher(user.email, folder.school_id, folder.grade, folder.section);
    if (!scopeCheck.ok) return res.status(scopeCheck.statusCode).json({ error: scopeCheck.error });

    const { error } = await supabase.from('class_portfolio_folders').delete().eq('id', folder.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('[DELETE /class-portfolio/folders/:id] error:', err.message);
    res.status(500).json({ error: 'Failed to delete folder' });
  }
});

module.exports = router;
