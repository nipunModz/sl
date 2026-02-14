// ============================================================
//  SL CHAT SERVER v3.0 - Full Featured
//  ✅ Large File Upload (50MB)
//  ✅ Video Upload Support
//  ✅ Stories/Status
//  ✅ Call Signaling
//  ✅ Reactions
//  ✅ Group Info/Members/Admin
//  ✅ Settings Sync
//  ✅ No Disconnect on Upload
// ============================================================

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { v4: uuid } = require('uuid');

const app = express();
const server = http.createServer(app);

// ⚠️ Socket timeout වැඩි කළා - disconnect fix!
const io = new Server(server, {
    cors: { origin: "*" },
    maxHttpBufferSize: 50e6,     // 50MB
    pingTimeout: 120000,         // 2 minutes
    pingInterval: 25000,
    connectTimeout: 60000,
});

const PORT = 3000;

const UPLOADS = path.join(__dirname, 'uploads');
const DATA = path.join(__dirname, 'data');
[UPLOADS, DATA].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use('/uploads', express.static(UPLOADS));

// ===== FILE UPLOAD - වැඩි size limit =====
const storage = multer.diskStorage({
    destination: (r, f, cb) => cb(null, UPLOADS),
    filename: (r, f, cb) => {
        const ext = path.extname(f.originalname).toLowerCase();
        cb(null, uuid() + ext);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
    fileFilter: (req, file, cb) => {
        // Allow all common types
        cb(null, true);
    }
});

// Upload endpoint - timeout වැඩි කළා
app.post('/upload', (req, res) => {
    // Set long timeout for large files
    req.setTimeout(300000); // 5 minutes
    res.setTimeout(300000);

    upload.single('file')(req, res, (err) => {
        if (err) {
            console.log('Upload error:', err.message);
            return res.status(400).json({ error: err.message });
        }
        if (!req.file) return res.status(400).json({ error: 'No file' });

        console.log(`📁 Uploaded: ${req.file.originalname} (${(req.file.size/1024).toFixed(1)}KB)`);

        res.json({
            url: '/uploads/' + req.file.filename,
            name: req.file.originalname,
            size: req.file.size,
            type: req.file.mimetype
        });
    });
});

// ===== DATA STORE =====
let users = {};
let messages = {};
let groups = {};
let stories = {};    // NEW: Stories/Status
let settings = {};   // NEW: User settings
const online = new Map();

// Load
try {
    const load = (n) => {
        const f = path.join(DATA, n + '.json');
        if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
        return null;
    };
    users = load('users') || {};
    messages = load('messages') || {};
    groups = load('groups') || {};
    stories = load('stories') || {};
    settings = load('settings') || {};
} catch (e) { console.log('Fresh start'); }

function save() {
    const s = (n, d) => fs.writeFileSync(path.join(DATA, n + '.json'), JSON.stringify(d));
    s('users', users); s('messages', messages); s('groups', groups);
    s('stories', stories); s('settings', settings);
}

function chatId(a, b) { return [a, b].sort().join('_'); }
function socketsFor(uid) {
    const s = []; online.forEach((u, sid) => { if (u === uid) s.push(sid); }); return s;
}
function onlineList() { return [...new Set(online.values())]; }

// Clean old stories (24hr)
function cleanStories() {
    const now = Date.now();
    Object.keys(stories).forEach(uid => {
        stories[uid] = (stories[uid] || []).filter(s => now - s.timestamp < 86400000);
        if (stories[uid].length === 0) delete stories[uid];
    });
    save();
}
setInterval(cleanStories, 600000); // Every 10 min

// ===== SOCKET.IO =====
io.on('connection', (socket) => {
    console.log('🔌 Connected:', socket.id);

    // === USER JOIN ===
    socket.on('user:join', (data, cb) => {
        let user;
        if (data.userId && users[data.userId]) {
            user = users[data.userId];
            user.username = data.username || user.username;
            user.avatarSeed = data.avatarSeed || user.avatarSeed;
            user.lastSeen = Date.now();
        } else {
            const id = uuid().substring(0, 8);
            user = { id, username: data.username, avatarSeed: data.avatarSeed || data.username,
                     about: 'Hey there! I use SL Chat 💬', lastSeen: Date.now(), createdAt: Date.now() };
            users[id] = user;
        }
        save();
        online.set(socket.id, user.id);
        socket.userId = user.id;
        socket.join('user:' + user.id);

        // Join groups
        Object.values(groups).forEach(g => {
            if (g.members && g.members.includes(user.id)) socket.join('group:' + g.id);
        });

        socket.broadcast.emit('user:online', { userId: user.id, username: user.username, avatarSeed: user.avatarSeed });

        const allUsers = Object.values(users).filter(u => u.id !== user.id);
        const myGroups = Object.values(groups).filter(g => g.members && g.members.includes(user.id));
        const onlines = onlineList();

        // Get all stories
        const allStories = {};
        Object.keys(stories).forEach(uid => {
            if (stories[uid] && stories[uid].length > 0) allStories[uid] = stories[uid];
        });

        cb({
            user,
            contacts: allUsers.map(u => ({ ...u, online: onlines.includes(u.id) })),
            groups: myGroups,
            onlineUsers: onlines,
            stories: allStories,
            settings: settings[user.id] || {},
        });
    });

    // === PRIVATE MESSAGE ===
    socket.on('msg:send', (data, cb) => {
        const from = socket.userId;
        if (!from) return;
        const cid = chatId(from, data.to);
        const msg = {
            id: uuid(), chatId: cid, from, to: data.to,
            text: data.text || '', type: data.type || 'text',
            fileUrl: data.fileUrl || null, fileName: data.fileName || null,
            fileSize: data.fileSize || null, fileMime: data.fileMime || null,
            duration: data.duration || null,
            replyTo: data.replyTo || null, forwarded: data.forwarded || false,
            timestamp: Date.now(), status: 'sent', reactions: {},
        };
        if (!messages[cid]) messages[cid] = [];
        messages[cid].push(msg);
        if (messages[cid].length > 500) messages[cid] = messages[cid].slice(-500);
        save();

        const socks = socketsFor(data.to);
        if (socks.length > 0) {
            msg.status = 'delivered';
            socks.forEach(s => io.to(s).emit('msg:receive', msg));
        }
        if (cb) cb({ ok: true, message: msg });
    });

    // === GROUP MESSAGE ===
    socket.on('msg:group', (data, cb) => {
        const from = socket.userId;
        const g = groups[data.groupId];
        if (!from || !g) return;
        const msg = {
            id: uuid(), chatId: data.groupId, from, groupId: data.groupId,
            text: data.text || '', type: data.type || 'text',
            fileUrl: data.fileUrl || null, fileName: data.fileName || null,
            fileSize: data.fileSize || null, fileMime: data.fileMime || null,
            duration: data.duration || null,
            replyTo: data.replyTo || null, forwarded: data.forwarded || false,
            timestamp: Date.now(), status: 'sent', reactions: {},
        };
        if (!messages[data.groupId]) messages[data.groupId] = [];
        messages[data.groupId].push(msg);
        save();
        socket.to('group:' + data.groupId).emit('msg:receive', msg);
        if (cb) cb({ ok: true, message: msg });
    });

    // === LOAD MESSAGES ===
    socket.on('msgs:load', (data, cb) => {
        const cid = data.groupId || chatId(socket.userId, data.userId);
        cb({ messages: (messages[cid] || []).slice(-100) });
    });

    // === TYPING ===
    socket.on('typing:start', (data) => {
        if (data.groupId) {
            socket.to('group:' + data.groupId).emit('typing:start', { userId: socket.userId, groupId: data.groupId });
        } else if (data.to) {
            socketsFor(data.to).forEach(s => io.to(s).emit('typing:start', { userId: socket.userId }));
        }
    });
    socket.on('typing:stop', (data) => {
        if (data.groupId) {
            socket.to('group:' + data.groupId).emit('typing:stop', { userId: socket.userId, groupId: data.groupId });
        } else if (data.to) {
            socketsFor(data.to).forEach(s => io.to(s).emit('typing:stop', { userId: socket.userId }));
        }
    });

    // === READ RECEIPTS ===
    socket.on('msg:read', (data) => {
        const cid = data.groupId || chatId(socket.userId, data.from);
        if (messages[cid]) {
            messages[cid].forEach(m => { if (m.from === data.from) m.status = 'read'; });
            save();
        }
        socketsFor(data.from).forEach(s => io.to(s).emit('msg:read', { chatId: cid, by: socket.userId }));
    });

    // === DELETE MESSAGE ===
    socket.on('msg:delete', (data) => {
        const cid = data.groupId || chatId(socket.userId, data.to);
        if (messages[cid]) {
            messages[cid] = messages[cid].filter(m => m.id !== data.msgId);
            save();
        }
        if (data.groupId) {
            socket.to('group:' + data.groupId).emit('msg:deleted', { msgId: data.msgId });
        } else {
            socketsFor(data.to).forEach(s => io.to(s).emit('msg:deleted', { msgId: data.msgId }));
        }
    });

    // === DELETE FOR EVERYONE ===
    socket.on('msg:deleteForAll', (data) => {
        const cid = data.groupId || chatId(socket.userId, data.to);
        if (messages[cid]) {
            messages[cid] = messages[cid].map(m =>
                m.id === data.msgId ? { ...m, text: '🚫 This message was deleted', type: 'deleted', fileUrl: null } : m
            );
            save();
        }
        if (data.groupId) {
            socket.to('group:' + data.groupId).emit('msg:updated', { msgId: data.msgId, text: '🚫 This message was deleted', type: 'deleted' });
        } else {
            socketsFor(data.to).forEach(s => io.to(s).emit('msg:updated', { msgId: data.msgId, text: '🚫 This message was deleted', type: 'deleted' }));
        }
    });

    // === REACTIONS ===
    socket.on('msg:reaction', (data) => {
        const cid = data.groupId || chatId(socket.userId, data.to);
        if (messages[cid]) {
            messages[cid] = messages[cid].map(m => {
                if (m.id === data.msgId) {
                    if (!m.reactions) m.reactions = {};
                    m.reactions[socket.userId] = data.reaction;
                    return m;
                }
                return m;
            });
            save();
        }
        // Broadcast
        if (data.groupId) {
            socket.to('group:' + data.groupId).emit('msg:reaction', { msgId: data.msgId, userId: socket.userId, reaction: data.reaction });
        } else {
            socketsFor(data.to).forEach(s => io.to(s).emit('msg:reaction', { msgId: data.msgId, userId: socket.userId, reaction: data.reaction }));
        }
    });

    // === FORWARD MESSAGE ===
    socket.on('msg:forward', (data, cb) => {
        const from = socket.userId;
        if (!from) return;
        const targets = Array.isArray(data.targets) ? data.targets : [data.targets];

        targets.forEach(target => {
            const isGroup = target.startsWith('g_');
            const cid = isGroup ? target : chatId(from, target);
            const msg = {
                id: uuid(), chatId: cid, from,
                to: isGroup ? undefined : target,
                groupId: isGroup ? target : undefined,
                text: data.text || '', type: data.type || 'text',
                fileUrl: data.fileUrl || null, fileName: data.fileName || null,
                forwarded: true,
                timestamp: Date.now(), status: 'sent', reactions: {},
            };
            if (!messages[cid]) messages[cid] = [];
            messages[cid].push(msg);

            if (isGroup) {
                socket.to('group:' + target).emit('msg:receive', msg);
            } else {
                socketsFor(target).forEach(s => io.to(s).emit('msg:receive', msg));
            }
        });
        save();
        if (cb) cb({ ok: true });
    });

    // === CREATE GROUP ===
    socket.on('group:create', (data, cb) => {
        const id = 'g_' + uuid().substring(0, 8);
        const g = {
            id, name: data.name, description: data.description || '',
            creator: socket.userId,
            admins: [socket.userId],
            members: [...new Set([socket.userId, ...data.members])],
            avatarSeed: data.avatarSeed || data.name,
            createdAt: Date.now(),
            settings: { onlyAdminsCanSend: false, onlyAdminsCanEdit: false },
        };
        groups[id] = g;

        // System message
        messages[id] = [{
            id: uuid(), chatId: id, from: 'system', groupId: id,
            text: `${users[socket.userId]?.username} created this group`, type: 'system', timestamp: Date.now()
        }];
        save();

        g.members.forEach(mid => {
            socketsFor(mid).forEach(s => {
                io.sockets.sockets.get(s)?.join('group:' + id);
                io.to(s).emit('group:created', g);
            });
        });

        if (cb) cb({ ok: true, group: g });
    });

    // === GROUP INFO UPDATE ===
    socket.on('group:update', (data) => {
        const g = groups[data.groupId];
        if (!g || !g.admins?.includes(socket.userId)) return;

        if (data.name) g.name = data.name;
        if (data.description !== undefined) g.description = data.description;
        if (data.avatarSeed) g.avatarSeed = data.avatarSeed;
        if (data.settings) g.settings = { ...g.settings, ...data.settings };
        save();

        io.to('group:' + g.id).emit('group:updated', g);
    });

    // === GROUP ADD MEMBER ===
    socket.on('group:addMember', (data) => {
        const g = groups[data.groupId];
        if (!g || !g.admins?.includes(socket.userId)) return;

        if (!g.members.includes(data.userId)) {
            g.members.push(data.userId);
            save();

            // Add system msg
            const sysMsg = {
                id: uuid(), chatId: g.id, from: 'system', groupId: g.id,
                text: `${users[data.userId]?.username || data.userId} was added`,
                type: 'system', timestamp: Date.now()
            };
            if (!messages[g.id]) messages[g.id] = [];
            messages[g.id].push(sysMsg);
            save();

            // Join socket room
            socketsFor(data.userId).forEach(s => {
                io.sockets.sockets.get(s)?.join('group:' + g.id);
                io.to(s).emit('group:created', g);
            });

            io.to('group:' + g.id).emit('group:updated', g);
            io.to('group:' + g.id).emit('msg:receive', sysMsg);
        }
    });

    // === GROUP REMOVE MEMBER ===
    socket.on('group:removeMember', (data) => {
        const g = groups[data.groupId];
        if (!g) return;
        // Only admin or self can remove
        if (!g.admins?.includes(socket.userId) && socket.userId !== data.userId) return;

        g.members = g.members.filter(m => m !== data.userId);
        g.admins = (g.admins || []).filter(a => a !== data.userId);
        save();

        const sysMsg = {
            id: uuid(), chatId: g.id, from: 'system', groupId: g.id,
            text: `${users[data.userId]?.username || data.userId} left the group`,
            type: 'system', timestamp: Date.now()
        };
        if (!messages[g.id]) messages[g.id] = [];
        messages[g.id].push(sysMsg);
        save();

        socketsFor(data.userId).forEach(s => {
            io.sockets.sockets.get(s)?.leave('group:' + g.id);
        });

        io.to('group:' + g.id).emit('group:updated', g);
        io.to('group:' + g.id).emit('msg:receive', sysMsg);
    });

    // === MAKE/REMOVE ADMIN ===
    socket.on('group:toggleAdmin', (data) => {
        const g = groups[data.groupId];
        if (!g || !g.admins?.includes(socket.userId)) return;

        if (g.admins.includes(data.userId)) {
            g.admins = g.admins.filter(a => a !== data.userId);
        } else {
            g.admins.push(data.userId);
        }
        save();
        io.to('group:' + g.id).emit('group:updated', g);
    });

    // === DELETE GROUP ===
    socket.on('group:delete', (data) => {
        const g = groups[data.groupId];
        if (!g || g.creator !== socket.userId) return;

        io.to('group:' + g.id).emit('group:deleted', { groupId: g.id });
        delete groups[g.id];
        delete messages[g.id];
        save();
    });

    // === CLEAR CHAT ===
    socket.on('chat:clear', (data) => {
        const cid = data.groupId || chatId(socket.userId, data.userId);
        messages[cid] = [];
        save();
    });

    // === STORIES/STATUS ===
    socket.on('story:add', (data, cb) => {
        const uid = socket.userId;
        if (!stories[uid]) stories[uid] = [];
        const story = {
            id: uuid(),
            userId: uid,
            type: data.type || 'text', // text, image
            text: data.text || '',
            imageUrl: data.imageUrl || null,
            bgColor: data.bgColor || '#6366F1',
            timestamp: Date.now(),
            viewers: [],
        };
        stories[uid].push(story);
        save();

        // Broadcast to all
        socket.broadcast.emit('story:new', { userId: uid, story });
        if (cb) cb({ ok: true, story });
    });

    socket.on('story:view', (data) => {
        const uid = data.userId;
        if (stories[uid]) {
            stories[uid].forEach(s => {
                if (s.id === data.storyId && !s.viewers.includes(socket.userId)) {
                    s.viewers.push(socket.userId);
                }
            });
            save();
        }
    });

    socket.on('stories:load', (cb) => {
        const allStories = {};
        Object.keys(stories).forEach(uid => {
            if (stories[uid] && stories[uid].length > 0) allStories[uid] = stories[uid];
        });
        cb(allStories);
    });

    // === PROFILE UPDATE ===
    socket.on('user:update', (data) => {
        if (users[socket.userId]) {
            if (data.username) users[socket.userId].username = data.username;
            if (data.about !== undefined) users[socket.userId].about = data.about;
            if (data.avatarSeed) users[socket.userId].avatarSeed = data.avatarSeed;
            save();
            socket.broadcast.emit('user:updated', { userId: socket.userId, ...data });
        }
    });

    // === SETTINGS ===
    socket.on('settings:save', (data) => {
        settings[socket.userId] = { ...(settings[socket.userId] || {}), ...data };
        save();
    });

    socket.on('settings:load', (cb) => {
        cb(settings[socket.userId] || {});
    });

    // === BLOCK USER ===
    socket.on('user:block', (data) => {
        if (!settings[socket.userId]) settings[socket.userId] = {};
        if (!settings[socket.userId].blocked) settings[socket.userId].blocked = [];
        if (!settings[socket.userId].blocked.includes(data.userId)) {
            settings[socket.userId].blocked.push(data.userId);
            save();
        }
    });

    socket.on('user:unblock', (data) => {
        if (settings[socket.userId]?.blocked) {
            settings[socket.userId].blocked = settings[socket.userId].blocked.filter(id => id !== data.userId);
            save();
        }
    });

    // === CALL SIGNALING ===
    socket.on('call:request', (data) => {
        const caller = users[socket.userId];
        socketsFor(data.to).forEach(s => {
            io.to(s).emit('call:incoming', {
                from: socket.userId,
                callerName: caller?.username,
                callerAvatar: caller?.avatarSeed,
                type: data.type
            });
        });
    });

    socket.on('call:accept', (data) => {
        socketsFor(data.to).forEach(s => io.to(s).emit('call:accepted', { from: socket.userId }));
    });

    socket.on('call:reject', (data) => {
        socketsFor(data.to).forEach(s => io.to(s).emit('call:rejected', { from: socket.userId }));
    });

    socket.on('call:end', (data) => {
        socketsFor(data.to).forEach(s => io.to(s).emit('call:ended', { from: socket.userId }));
    });

    // WebRTC signaling
    socket.on('webrtc:offer', (data) => {
        socketsFor(data.to).forEach(s => io.to(s).emit('webrtc:offer', { offer: data.offer, from: socket.userId }));
    });
    socket.on('webrtc:answer', (data) => {
        socketsFor(data.to).forEach(s => io.to(s).emit('webrtc:answer', { answer: data.answer, from: socket.userId }));
    });
    socket.on('webrtc:ice', (data) => {
        socketsFor(data.to).forEach(s => io.to(s).emit('webrtc:ice', { candidate: data.candidate, from: socket.userId }));
    });

    // === DISCONNECT ===
    socket.on('disconnect', () => {
        const uid = online.get(socket.id);
        online.delete(socket.id);
        if (uid) {
            if (users[uid]) { users[uid].lastSeen = Date.now(); save(); }
            socket.broadcast.emit('user:offline', { userId: uid, lastSeen: Date.now() });
        }
    });
});

// Health
app.get('/api/health', (r, res) => res.json({ ok: true, users: Object.keys(users).length, online: onlineList().length }));

// START
server.listen(PORT, '0.0.0.0', () => {
    console.log(`
╔══════════════════════════════════════╗
║   🇱🇰 SL CHAT SERVER v3.0           ║
║   🌐 http://localhost:${PORT}            ║
║   📁 Max upload: 50MB               ║
║   ⏱️  Timeout: 2 minutes            ║
║   📱 Stories ✅ Groups ✅ Calls ✅    ║
╚══════════════════════════════════════╝
    `);
});