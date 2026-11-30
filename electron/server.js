// 내장 송출 서버: 조작 화면과 프릭샷 오버레이(웹 소스)를 제공하고, 상태를 WebSocket으로 실시간 전달한다.
// 127.0.0.1 에만 열어서 외부 접속과 윈도우 방화벽 팝업을 막는다.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const ROUTES = {
  '/': 'control/index.html',
  '/control': 'control/index.html',
  '/overlay/1': 'overlay/index.html',
  '/overlay/2': 'overlay/index.html',
};

// 프로리그 엔트리 연동: TUF 사이트의 공개 조회(/api/pl/scoreboard)를 대신 받아 조작 화면에 넘긴다.
// 조작 화면(127.0.0.1)에서 바로 부르면 다른 주소라 막히므로 내장 서버를 거친다. 시험할 때는 TUF_SITE_URL 로 바꿀 수 있다.
const SITE_URL = (process.env.TUF_SITE_URL || 'https://tufelopl.vercel.app').replace(/\/+$/, '');

async function proxyProleague(date, res) {
  const send = (code, body) =>
    res.writeHead(code, { 'content-type': MIME['.json'], 'cache-control': 'no-store' }).end(body);
  const q = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? `?date=${date}` : '';
  try {
    const r = await fetch(`${SITE_URL}/api/pl/scoreboard${q}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    let ok = r.ok;
    try {
      JSON.parse(text);
    } catch {
      ok = false;
    }
    if (ok) return send(200, text);
    const error =
      r.status === 404 ? '사이트에 아직 연동 기능이 없습니다. 사이트 업데이트 후 다시 시도하세요.' : `사이트 응답 오류 (${r.status})`;
    send(502, JSON.stringify({ error }));
  } catch {
    send(502, JSON.stringify({ error: '사이트에 연결하지 못했습니다. 인터넷 연결을 확인하세요.' }));
  }
}

function startServer({ dataDir, staticDir, port = 7777, tries = 10 }) {
  const root = path.resolve(staticDir);
  const stateFile = path.join(dataDir, 'state.json');

  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    state = null; // 첫 실행: 조작 화면이 기본값을 보내 준다
  }

  let saveTimer = null;
  function flush() {
    clearTimeout(saveTimer);
    if (!state) return;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, stateFile);
    } catch (err) {
      console.error('상태 저장 실패', err);
    }
  }
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 300);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const clean = url.pathname.replace(/\/+$/, '') || '/';
    if (clean === '/api/proleague') {
      void proxyProleague(url.searchParams.get('date'), res);
      return;
    }
    const rel = ROUTES[clean] || decodeURIComponent(clean).replace(/^\/+/, '');
    const file = path.resolve(root, rel);
    if (!file.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('없는 페이지입니다');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(buf);
    });
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'state', state }));
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.type !== 'state' || !msg.state || typeof msg.state !== 'object') return;
      state = msg.state;
      scheduleSave();
      const out = JSON.stringify({ type: 'state', state });
      for (const client of wss.clients) {
        if (client !== ws && client.readyState === 1) client.send(out);
      }
    });
  });

  return new Promise((resolve, reject) => {
    let current = port;
    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && current < port + tries - 1) {
        current += 1;
        server.listen(current, '127.0.0.1');
      } else {
        reject(err);
      }
    };
    server.on('error', onError);
    server.once('listening', () => {
      server.off('error', onError);
      resolve({
        port: current,
        flush,
        close() {
          flush();
          wss.close();
          server.close();
        },
      });
    });
    server.listen(current, '127.0.0.1');
  });
}

module.exports = { startServer };
