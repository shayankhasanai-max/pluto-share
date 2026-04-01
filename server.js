const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;
const rooms = new Map();

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, new Set());
  }
  return rooms.get(roomId);
}

function sendJson(socket, payload) {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(payload));
  }
}

function broadcastPeers(room) {
  const clients = [...room];
  clients.forEach((client, index) => {
    sendJson(client, {
      type: 'room_info',
      peers: clients.length,
      ready: clients.length === 2,
      role: index === 0 ? 'host' : 'guest',
    });
  });
}

function removeClientFromRoom(client) {
  if (!client.roomId) {
    return;
  }

  const room = rooms.get(client.roomId);
  if (!room) {
    return;
  }

  room.delete(client);

  [...room].forEach((peer) => {
    sendJson(peer, { type: 'peer_left' });
  });

  if (room.size === 0) {
    rooms.delete(client.roomId);
  } else {
    broadcastPeers(room);
  }
}

wss.on('connection', (socket) => {
  socket.roomId = null;

  sendJson(socket, {
    type: 'welcome',
    message: 'Connected to signaling server.',
  });

  socket.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_err) {
      sendJson(socket, { type: 'error', message: 'Invalid JSON message.' });
      return;
    }

    if (msg.type === 'join') {
      const roomId = String(msg.roomId || '').trim().toUpperCase();

      if (!/^[A-Z0-9]{4,10}$/.test(roomId)) {
        sendJson(socket, {
          type: 'error',
          message: 'Room code must be 4-10 letters/numbers.',
        });
        return;
      }

      removeClientFromRoom(socket);

      const room = getRoom(roomId);
      if (room.size >= 2) {
        sendJson(socket, { type: 'error', message: 'Room is full.' });
        return;
      }

      socket.roomId = roomId;
      room.add(socket);

      sendJson(socket, { type: 'joined', roomId });
      broadcastPeers(room);
      return;
    }

    if (msg.type === 'signal') {
      const room = rooms.get(socket.roomId);
      if (!room) {
        sendJson(socket, { type: 'error', message: 'Join a room first.' });
        return;
      }

      [...room].forEach((peer) => {
        if (peer !== socket) {
          sendJson(peer, {
            type: 'signal',
            data: msg.data,
          });
        }
      });
      return;
    }

    sendJson(socket, { type: 'error', message: 'Unknown message type.' });
  });

  socket.on('close', () => {
    removeClientFromRoom(socket);
  });

  socket.on('error', () => {
    removeClientFromRoom(socket);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Movie Bridge running on http://0.0.0.0:${PORT}`);
});
