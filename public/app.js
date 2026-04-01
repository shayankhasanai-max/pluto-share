const roomCodeInput = document.getElementById('roomCode');
const joinBtn = document.getElementById('joinBtn');
const movieInput = document.getElementById('movieInput');
const sendBtn = document.getElementById('sendBtn');
const statusBox = document.getElementById('statusBox');
const sendProgress = document.getElementById('sendProgress');
const receiveProgress = document.getElementById('receiveProgress');
const sendText = document.getElementById('sendText');
const receiveText = document.getElementById('receiveText');
const downloadLink = document.getElementById('downloadLink');

const CHUNK_SIZE = 64 * 1024;
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024;

let ws;
let pc;
let dc;
let role = null;
let roomReady = false;
let joinedRoom = null;
let objectUrl = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let manualClose = false;

let incomingMeta = null;
let incomingBuffers = [];
let incomingSize = 0;

function setStatus(text, isError = false) {
  statusBox.textContent = text;
  statusBox.style.color = isError ? 'var(--danger)' : 'var(--muted)';
}

function updateSendProgress(value) {
  const pct = Math.max(0, Math.min(100, value));
  sendProgress.value = pct;
  sendText.textContent = `${pct.toFixed(1)}%`;
}

function updateReceiveProgress(value) {
  const pct = Math.max(0, Math.min(100, value));
  receiveProgress.value = pct;
  receiveText.textContent = `${pct.toFixed(1)}%`;
}

function statusForSocketIssue() {
  if (window.location.protocol === 'file:') {
    return 'Open the app from the server URL (http://<computer-ip>:3000), not as a local file.';
  }
  return 'Cannot reach server. Check: server is running (`npm start`), URL uses your computer IP with :3000, and firewall allows Node.';
}

function scheduleReconnect() {
  if (manualClose || reconnectTimer) {
    return;
  }

  const delayMs = Math.min(1000 * 2 ** reconnectAttempts, 10000);
  reconnectAttempts += 1;
  setStatus(`Signaling offline. Reconnecting in ${Math.ceil(delayMs / 1000)}s...`, true);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delayMs);
}

function connectWebSocket() {
  if (manualClose) {
    return;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${protocol}://${window.location.host}`);

  ws.addEventListener('open', () => {
    reconnectAttempts = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (joinedRoom) {
      ws.send(JSON.stringify({ type: 'join', roomId: joinedRoom }));
      setStatus(`Reconnected. Rejoining room ${joinedRoom}...`);
      return;
    }

    setStatus('Connected. Enter a room code and join.');
  });

  ws.addEventListener('message', async (event) => {
    const message = JSON.parse(event.data);

    if (message.type === 'error') {
      setStatus(message.message, true);
      return;
    }

    if (message.type === 'joined') {
      joinedRoom = message.roomId;
      setStatus(`Joined room ${joinedRoom}. Waiting for second phone...`);
      return;
    }

    if (message.type === 'room_info') {
      role = message.role;
      roomReady = message.ready;

      if (!roomReady) {
        setStatus('Room has 1 device. Open this page on the second phone and join the same code.');
        return;
      }

      setStatus('Both phones connected. Creating secure transfer channel...');
      await ensurePeerConnection(role === 'host');
      return;
    }

    if (message.type === 'signal') {
      await handleSignal(message.data);
      return;
    }

    if (message.type === 'peer_left') {
      setStatus('Other phone left the room.');
      sendBtn.disabled = true;
      roomReady = false;
      closePeer();
      return;
    }
  });

  ws.addEventListener('close', () => {
    setStatus(statusForSocketIssue(), true);
    sendBtn.disabled = true;
    roomReady = false;
    closePeer();
    scheduleReconnect();
  });

  ws.addEventListener('error', () => {
    setStatus(statusForSocketIssue(), true);
  });
}

function sendSignal(data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return;
  }
  ws.send(JSON.stringify({ type: 'signal', data }));
}

function createPeerConnection() {
  if (pc) {
    return pc;
  }

  pc = new RTCPeerConnection({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  });

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      sendSignal({ candidate: event.candidate });
    }
  };

  pc.onconnectionstatechange = () => {
    if (!pc) {
      return;
    }

    const state = pc.connectionState;
    if (state === 'connected') {
      setStatus('Connected. Pick a movie and tap Send Movie.');
      sendBtn.disabled = !(dc && dc.readyState === 'open');
    } else if (state === 'disconnected' || state === 'failed') {
      setStatus('Peer connection lost. Rejoin room.', true);
      sendBtn.disabled = true;
    }
  };

  pc.ondatachannel = (event) => {
    dc = event.channel;
    setupDataChannel();
  };

  return pc;
}

async function ensurePeerConnection(isOfferer) {
  if (!roomReady || !joinedRoom) {
    return;
  }

  const connection = createPeerConnection();

  if (isOfferer && !dc) {
    dc = connection.createDataChannel('movie-transfer', { ordered: true });
    setupDataChannel();

    const offer = await connection.createOffer();
    await connection.setLocalDescription(offer);
    sendSignal({ sdp: connection.localDescription });
  }
}

async function handleSignal(signal) {
  const connection = createPeerConnection();

  if (signal.sdp) {
    const desc = new RTCSessionDescription(signal.sdp);
    await connection.setRemoteDescription(desc);

    if (desc.type === 'offer') {
      const answer = await connection.createAnswer();
      await connection.setLocalDescription(answer);
      sendSignal({ sdp: connection.localDescription });
    }
    return;
  }

  if (signal.candidate) {
    try {
      await connection.addIceCandidate(new RTCIceCandidate(signal.candidate));
    } catch (_err) {
      setStatus('Could not add network candidate.', true);
    }
  }
}

function setupDataChannel() {
  if (!dc) {
    return;
  }

  dc.binaryType = 'arraybuffer';

  dc.onopen = () => {
    setStatus('Transfer channel is ready. Pick a movie and send.');
    sendBtn.disabled = false;
  };

  dc.onclose = () => {
    setStatus('Transfer channel closed. Rejoin room.', true);
    sendBtn.disabled = true;
  };

  dc.onerror = () => {
    setStatus('Data channel error.', true);
    sendBtn.disabled = true;
  };

  dc.onmessage = async (event) => {
    const payload = event.data;

    if (typeof payload === 'string') {
      const msg = JSON.parse(payload);

      if (msg.type === 'meta') {
        incomingMeta = msg;
        incomingBuffers = [];
        incomingSize = 0;
        updateReceiveProgress(0);
        downloadLink.classList.add('hidden');
        setStatus(`Receiving ${msg.name}...`);
      }

      if (msg.type === 'end') {
        const blob = new Blob(incomingBuffers, {
          type: incomingMeta?.mime || 'application/octet-stream',
        });

        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
        }

        objectUrl = URL.createObjectURL(blob);
        downloadLink.href = objectUrl;
        downloadLink.download = incomingMeta?.name || 'movie';
        downloadLink.textContent = `Download ${incomingMeta?.name || 'movie'}`;
        downloadLink.classList.remove('hidden');
        updateReceiveProgress(100);
        setStatus('Movie received. Tap download to save it.');
      }
      return;
    }

    let chunk;
    if (payload instanceof Blob) {
      chunk = await payload.arrayBuffer();
    } else {
      chunk = payload;
    }

    incomingBuffers.push(chunk);
    incomingSize += chunk.byteLength;

    if (incomingMeta?.size) {
      updateReceiveProgress((incomingSize / incomingMeta.size) * 100);
    }
  };
}

function closePeer() {
  if (dc) {
    dc.close();
    dc = null;
  }

  if (pc) {
    pc.close();
    pc = null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendMovie() {
  const file = movieInput.files?.[0];
  if (!file) {
    setStatus('Pick a movie file first.', true);
    return;
  }

  if (!dc || dc.readyState !== 'open') {
    setStatus('Transfer channel not ready yet.', true);
    return;
  }

  updateSendProgress(0);
  setStatus(`Sending ${file.name}...`);

  dc.send(
    JSON.stringify({
      type: 'meta',
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
    })
  );

  let offset = 0;

  while (offset < file.size) {
    while (dc.bufferedAmount > MAX_BUFFERED_AMOUNT) {
      await sleep(20);
    }

    const slice = file.slice(offset, offset + CHUNK_SIZE);
    const buffer = await slice.arrayBuffer();
    dc.send(buffer);

    offset += buffer.byteLength;
    updateSendProgress((offset / file.size) * 100);
  }

  dc.send(JSON.stringify({ type: 'end' }));
  setStatus('Movie sent successfully.');
}

joinBtn.addEventListener('click', async () => {
  const roomId = roomCodeInput.value.trim().toUpperCase();

  if (!/^[A-Z0-9]{4,10}$/.test(roomId)) {
    setStatus('Room code must be 4-10 letters/numbers.', true);
    return;
  }

  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setStatus(`${statusForSocketIssue()} Trying to reconnect now...`, true);
    connectWebSocket();
    return;
  }

  closePeer();
  sendBtn.disabled = true;
  updateSendProgress(0);
  updateReceiveProgress(0);

  ws.send(JSON.stringify({ type: 'join', roomId }));
});

sendBtn.addEventListener('click', sendMovie);

window.addEventListener('beforeunload', () => {
  manualClose = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
  }
  closePeer();
  if (ws) {
    ws.close();
  }
});

connectWebSocket();
