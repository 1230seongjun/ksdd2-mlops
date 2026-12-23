// 로그인 화면: 배경의 정류자 표면 사진, 비밀번호 보기 · Caps Lock · 분실 안내.
// 로그인 요청과 세션은 session.js 가 맡는다. 사진은 /api/auth/login-photos 에서 받고, 받지 못해도 로그인은 된다
(() => {
  const screen = document.getElementById("login-screen");
  const form = document.getElementById("login-form");
  const canvas = document.getElementById("login-photos");
  const pause = document.getElementById("login-pause");

  // ---------- 입력 칸 ----------
  for (const button of screen.querySelectorAll("[data-reveal]")) {
    const input = document.getElementById(button.dataset.reveal);
    const reveal = on => {
      input.type = on ? "text" : "password";
      button.textContent = on ? "숨기기" : "보기";
      button.setAttribute("aria-pressed", String(on));
    };
    button.addEventListener("click", () => reveal(input.type === "password"));
    input.form.addEventListener("submit", () => reveal(false));   // 보이는 채로 보내면 브라우저가 일반 입력으로 기억할 수 있다
  }
  const caps = document.getElementById("login-caps");
  for (const type of ["keydown", "keyup"]) {
    form.elements.password.addEventListener(type, event => { caps.hidden = !event.getModifierState?.("CapsLock"); });
  }
  form.elements.password.addEventListener("blur", () => { caps.hidden = true; });
  const forgot = document.getElementById("login-forgot");
  forgot.addEventListener("click", () => {
    const help = document.getElementById("login-help");
    help.hidden = !help.hidden;
    forgot.setAttribute("aria-expanded", String(!help.hidden));
  });

  // ---------- 배경: 줄마다 다른 속도로 내려오고, 검사선을 지난 결함에 라벨 상자 → 유형 순서로 표시한다 ----------
  const WIDTH = 184, HEIGHT = 597, GAP = 2, FADE = 84, PITCH = HEIGHT - FADE, SPEED = .036, RATE = [.62, 1.2, .85, 1.45, 1, .72], BOX_MS = 700, TYPE_MS = 1500;
  const ENGLISH = { 갈적색: "Brown", 청색: "Blue", 표면: "Surface", 흑색: "Black" };
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let photos = [], lanes = [], stopped = false, frame = 0, last = 0, requested = false;

  // 위아래 사진이 한 면처럼 이어지게: 위 · 아래 끝의 평균 색을 같은 값으로 맞추고, 위쪽 끝은 얼룩진 경계로 투명하게 만들어 앞 사진 위에 겹친다
  const TONE = [42, 41, 43];
  const mask = (() => {
    const noise = step => {
      const columns = Math.ceil(WIDTH / step) + 2, values = Array.from({ length: columns * (Math.ceil(FADE / step) + 2) }, Math.random);
      return (x, y) => {
        const i = Math.floor(x / step), j = Math.floor(y / step), u = x / step - i, v = y / step - j, at = j * columns + i;
        return (values[at] * (1 - u) + values[at + 1] * u) * (1 - v) + (values[at + columns] * (1 - u) + values[at + columns + 1] * u) * v;
      };
    };
    const fine = noise(4), coarse = noise(17);
    return (x, y) => Math.max(0, Math.min(1, (y / FADE * 1.4 - .2 - (fine(x, y) + coarse(x, y)) / 2) * 3 + .5));
  })();
  function blendable(image) {
    const sheet = document.createElement("canvas");
    sheet.width = WIDTH; sheet.height = HEIGHT;
    const c = sheet.getContext("2d", { willReadFrequently: true });
    c.drawImage(image, 0, 0, WIDTH, HEIGHT);
    const pixels = c.getImageData(0, 0, WIDTH, HEIGHT), data = pixels.data;
    const shift = from => TONE.map((tone, channel) => {
      let sum = 0;
      for (let i = from * WIDTH; i < (from + FADE) * WIDTH; i++) sum += data[i * 4 + channel];
      return tone - sum / (FADE * WIDTH);
    });
    const top = shift(0), bottom = shift(HEIGHT - FADE);
    for (let y = 0; y < HEIGHT; y++) for (let x = 0, t = y / HEIGHT; x < WIDTH; x++) {
      const i = (y * WIDTH + x) * 4;
      for (let channel = 0; channel < 3; channel++) data[i + channel] += top[channel] * (1 - t) + bottom[channel] * t;
      if (y < FADE) data[i + 3] = 255 * mask(x, y);
    }
    c.putImageData(pixels, 0, 0);
    return sheet;
  }

  // 줄마다 첫 결함을 검사선 근처에 놓고 시작한다. 양수면 이미 선을 지나 처음부터 표시된다
  const LEAD = [-60, 130, -230, 70, -140];
  function build(count, line) {
    const rows = Math.ceil(photos.length / count);
    lanes = Array.from({ length: count }, (_, lane) => {
      const list = Array.from({ length: rows }, (_, row) => photos[(row * count + lane) % photos.length]);
      const total = rows * PITCH, first = Math.max(0, list.findIndex(photo => photo.box));
      const y = line - first * PITCH - (list[first].box?.[1] ?? 0) + LEAD[lane % LEAD.length];
      return { list, y: ((y % total) + total) % total, rate: RATE[lane % RATE.length] };
    });
  }

  function corners(c, x, y, w, h) {
    const k = Math.min(w, h) * .28;
    c.beginPath();
    for (const [px, py, dx, dy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]]) {
      c.moveTo(px + dx * k, py); c.lineTo(px, py); c.lineTo(px, py + dy * k);
    }
    c.stroke();
  }

  function draw(now) {
    frame = 0;
    if (screen.hidden || !photos.length) return;
    const elapsed = Math.max(0, Math.min(50, now - last)), w = canvas.clientWidth, h = canvas.clientHeight, ratio = Math.min(2, devicePixelRatio || 1);
    last = now;
    const count = w >= 700 ? 5 : Math.max(2, Math.round(w / 200));
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
      canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    }
    const c = canvas.getContext("2d"), z = (w + GAP) / count / (WIDTH + GAP), line = h * (h < 300 ? .3 : .48);
    if (lanes.length !== count) build(count, line / z);
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    c.fillStyle = "#0b0c0f"; c.fillRect(0, 0, w, h);
    const marks = [];
    lanes.forEach((lane, index) => {
      const total = lane.list.length * PITCH, x = index * (WIDTH + GAP) * z;
      if (!stopped) lane.y = (lane.y + elapsed * SPEED * lane.rate) % total;
      for (let turn = -2; turn * total + lane.y < h / z; turn++) lane.list.forEach((photo, row) => {
        const y = (turn * total + lane.y + row * PITCH) * z;
        if (y > h || y + HEIGHT * z < 0) return;
        c.drawImage(photo.image, x, y, WIDTH * z, HEIGHT * z);
        if (photo.box) marks.push({ photo, x, y, rate: lane.rate });
      });
    });
    const glow = c.createLinearGradient(0, line - 90, 0, line);
    glow.addColorStop(0, "rgba(120,190,255,0)"); glow.addColorStop(1, "rgba(120,190,255,.2)");
    c.fillStyle = glow; c.fillRect(0, line - 90, w, 90);
    c.fillStyle = "rgba(170,215,255,.95)"; c.fillRect(0, line - 1, w, 2);
    for (const { photo, x, y, rate } of marks) {
      const [bx, by, bw, bh] = photo.box, X = x + bx * z - 6, Y = y + by * z - 6, W = bw * z + 12, H = bh * z + 12;
      const passed = (Y - line) / z / (SPEED * rate);   // 상자 전체가 검사선을 지난 뒤 흐른 시간(ms)
      if (passed < BOX_MS) continue;
      const enter = Math.min(1, (passed - BOX_MS) / 350), spread = (1 - enter) * 14;
      c.globalAlpha = enter; c.strokeStyle = "#ff4a3d"; c.lineWidth = 2.5;
      corners(c, X - spread, Y - spread, W + 2 * spread, H + 2 * spread);
      c.globalAlpha = Math.max(0, Math.min(1, (passed - TYPE_MS) / 300));
      const text = document.documentElement.lang === "en" ? `${ENGLISH[photo.label] ?? photo.label} defect` : `${photo.label} 결함`;
      c.font = '700 15px system-ui, "Noto Sans KR", "Malgun Gothic", sans-serif';
      const width = c.measureText(text).width + 18, left = Math.max(2, Math.min(X - 1, w - width - 4));
      c.fillStyle = "#ff4a3d"; c.fillRect(left, Y - 30, width, 24);
      c.fillStyle = "#1a0504"; c.fillText(text, left + 9, Y - 13);
      c.globalAlpha = 1;
    }
    if (!stopped) schedule();
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(draw); }

  function setStopped(value) {
    stopped = value;
    pause.textContent = value ? "움직임 켜기" : "움직임 멈추기";
    last = performance.now();
    schedule();
  }
  pause.addEventListener("click", () => setStopped(!stopped));
  reduced.addEventListener("change", () => setStopped(reduced.matches));
  new ResizeObserver(schedule).observe(canvas);   // 멈춘 상태에서도 창 크기에 맞춰 다시 그린다

  async function load() {
    const response = await fetch("/api/auth/login-photos");
    if (!response.ok) return;
    const list = await response.json();
    const loaded = await Promise.all(list.map(async photo => {
      const image = new Image();
      image.src = `/api/auth/login-photos/${photo.id}`;
      return image.decode().then(() => ({ ...photo, image: blendable(image) }), () => null);
    }));
    photos = loaded.filter(Boolean);
    pause.hidden = !photos.length;
    setStopped(reduced.matches);
  }

  // 로그인 화면이 처음 보일 때만 사진을 받는다 (이미 로그인한 사용자는 받지 않는다)
  function shown() {
    if (screen.hidden) return;
    last = performance.now();
    if (requested) { schedule(); return; }
    requested = true;
    load().catch(() => { requested = false; });
  }
  new MutationObserver(shown).observe(screen, { attributes: true, attributeFilter: ["hidden"] });
  shown();
})();
