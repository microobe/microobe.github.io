(() => {
  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');

  // Логическое разрешение арены
  const W = 960;
  const H = 540;
  canvas.width = W;
  canvas.height = H;

  // Константы физики и механик
  const GRAVITY = 0.65;
  const MAX_HP = 1000;
  const COMBO_TIMEOUT = 150;          // ~2.5 сек при 60 FPS до окончания серии комбо
  const PCT_GAIN_PER_HIT = 12;        // Сколько добавочного % прибавляется за попадание
  const PCT_LOSS_ON_HIT = 18;         // Сколько добавочного % теряется, когда тебя бьёт враг
  const MAX_CHARGE_FRAMES = 50;       // Время полной зарядки шара (~0.8 сек)
  const SHIELD_BREAK_COOLDOWN = 420;  // 7 секунд перезарядки при поломке щита (60 FPS * 7)

  // Облачные MQTT-брокеры поверх защищённого WebSocket (основной + резервный)
  const MQTT_BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt'
  ];
  const TOPIC_PREFIX = 'scf-super-combo-fight/v5/rooms/';

  // --- Встроенный звуковой синтезатор (Web Audio API — без внешних файлов) ---
  const SFX = (() => {
    let audioCtx = null;

    function getCtx() {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) audioCtx = new Ctx();
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      return audioCtx;
    }

    function playTone({ type = 'sine', freqStart = 440, freqEnd = 220, duration = 0.12, gain = 0.16, delay = 0 }) {
      const ctx = getCtx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const vol = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freqStart, now);
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), now + duration);

      vol.gain.setValueAtTime(0.001, now);
      vol.gain.linearRampToValueAtTime(gain, now + 0.01);
      vol.gain.exponentialRampToValueAtTime(0.0008, now + duration);

      osc.connect(vol);
      vol.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    function playNoise({ duration = 0.15, gain = 0.18, filterFreq = 900, delay = 0 }) {
      const ctx = getCtx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const sampleCount = Math.max(1, Math.floor(ctx.sampleRate * duration));
      const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < sampleCount; i++) {
        data[i] = Math.random() * 2 - 1;
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(filterFreq, now);

      const vol = ctx.createGain();
      vol.gain.setValueAtTime(gain, now);
      vol.gain.exponentialRampToValueAtTime(0.001, now + duration);

      src.connect(filter);
      filter.connect(vol);
      vol.connect(ctx.destination);
      src.start(now);
      src.stop(now + duration + 0.02);
    }

    return {
      unlock: () => getCtx(),
      jump: () => playTone({ type: 'triangle', freqStart: 240, freqEnd: 560, duration: 0.13, gain: 0.13 }),
      dash: () => {
        playNoise({ duration: 0.14, gain: 0.18, filterFreq: 1400 });
        playTone({ type: 'sine', freqStart: 520, freqEnd: 180, duration: 0.12, gain: 0.1 });
      },
      slash: (stage = 1) => {
        const pitch = stage === 3 ? 1.25 : (stage === 2 ? 1.1 : 1.0);
        playNoise({ duration: 0.11, gain: 0.2, filterFreq: 1800 * pitch });
        playTone({ type: 'sawtooth', freqStart: 620 * pitch, freqEnd: 170, duration: 0.11, gain: 0.11 });
      },
      downDashStart: () => {
        playTone({ type: 'sawtooth', freqStart: 680, freqEnd: 140, duration: 0.22, gain: 0.15 });
      },
      downSlamHit: (heightRatio = 0) => {
        const boomFreq = 130 + heightRatio * 40;
        playTone({ type: 'sawtooth', freqStart: boomFreq, freqEnd: 34, duration: 0.34, gain: 0.28 });
        playNoise({ duration: 0.24, gain: 0.26, filterFreq: 520 });
        if (heightRatio > 0.35) {
          playTone({ type: 'square', freqStart: 520, freqEnd: 880, duration: 0.16, gain: 0.12, delay: 0.04 });
        }
      },
      hit: (heavy = false) => {
        playTone({ type: 'square', freqStart: heavy ? 190 : 250, freqEnd: 55, duration: heavy ? 0.18 : 0.11, gain: heavy ? 0.22 : 0.15 });
        playNoise({ duration: heavy ? 0.14 : 0.08, gain: heavy ? 0.2 : 0.13, filterFreq: 750 });
      },
      shoot: (charged = false) => {
        if (charged) {
          playTone({ type: 'sawtooth', freqStart: 320, freqEnd: 920, duration: 0.12, gain: 0.16 });
          playTone({ type: 'sine', freqStart: 780, freqEnd: 190, duration: 0.24, gain: 0.2, delay: 0.06 });
        } else {
          playTone({ type: 'sine', freqStart: 640, freqEnd: 260, duration: 0.12, gain: 0.14 });
        }
      },
      block: () => {
        playTone({ type: 'sine', freqStart: 920, freqEnd: 1240, duration: 0.09, gain: 0.14 });
      },
      shieldBreak: () => {
        playNoise({ duration: 0.28, gain: 0.26, filterFreq: 2200 });
        playTone({ type: 'sawtooth', freqStart: 420, freqEnd: 65, duration: 0.32, gain: 0.22 });
      },
      ringOut: () => {
        playTone({ type: 'sawtooth', freqStart: 310, freqEnd: 60, duration: 0.42, gain: 0.2 });
      }
    };
  })();

  window.addEventListener('pointerdown', () => SFX.unlock(), { once: true });
  window.addEventListener('keydown', () => SFX.unlock(), { once: true });

  // Настройки уровней сложности бота
  const DIFFICULTIES = {
    easy: {
      label: 'Бот (Лёгкий)',
      thinkMin: 20,
      thinkRand: 16,
      moveSpeed: 0.72,
      chaseChance: 0.78,
      attackChance: 0.55,
      shootChance: 0.20,
      chargeChance: 0.0,
      dashChance: 0.05,
      jumpAttackChance: 0.15,
      shieldChance: 0.15
    },
    medium: {
      label: 'Бот (Средний)',
      thinkMin: 11,
      thinkRand: 9,
      moveSpeed: 0.92,
      chaseChance: 0.90,
      attackChance: 0.78,
      shootChance: 0.42,
      chargeChance: 0.35,
      dashChance: 0.25,
      jumpAttackChance: 0.40,
      shieldChance: 0.48
    },
    hard: {
      label: 'Бот (Сложный)',
      thinkMin: 5,
      thinkRand: 5,
      moveSpeed: 1.05,
      chaseChance: 0.97,
      attackChance: 0.92,
      shootChance: 0.60,
      chargeChance: 0.65,
      dashChance: 0.50,
      jumpAttackChance: 0.65,
      shieldChance: 0.80
    }
  };

  let gameMode = 'duel';         // 'duel' | 'arena' | 'survival' | 'practice'
  let currentDifficulty = 'easy';
  let gameState = 'menu';        // 'menu' | 'playing' | 'gameover'
  let animTick = 0;

  // Счётчики для режима выживания и практики
  let survivalKills = 0;
  let survivalBest = parseInt(localStorage.getItem('scf_survival_best') || '0', 10) || 0;
  let practiceTotalDamage = 0;

  // --- Состояние Распределённого Мультиплеера (MQTT + локальный BroadcastChannel для 0ms на одном ПК) ---
  let mqttClient = null;
  let localBus = null; // BroadcastChannel для мгновенной синхронизации между вкладками/окнами одного браузера
  let lobbyPlayers = {};  // clientId -> { id, nick, team, inBattle, lastSeen }
  let myClientId = 'p_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
  let currentRoomName = '';
  let heartbeatInterval = null;
  let stateSyncInterval = null;
  let connectTimeout = null;
  let arenaMatchStartTime = 0;
  let arenaHadBothTeams = false;
  let projSeq = 0;
  let processedHitIds = new Set();
  let lastSentStateHash = '';
  let lastSentStateTime = 0;

  // Защита от XSS и мусорных символов в нике и названии комнаты
  function sanitizeNick(raw) {
    const cleaned = String(raw || '').replace(/[<>&"'`\\/\x00-\x1F\x7F]/g, '').trim().slice(0, 14);
    return cleaned || 'Боец';
  }

  function sanitizeRoom(raw) {
    return String(raw || '').toLowerCase().replace(/[^a-zа-яё0-9_-]/gi, '').slice(0, 16);
  }

  // Платформы киберпанк-крыши
  const platforms = [
    { x: 180, y: 400, w: 600, h: 24, main: true },
    { x: 240, y: 275, w: 170, h: 14, main: false },
    { x: 550, y: 275, w: 170, h: 14, main: false }
  ];

  // Генерация фонового ночного мегаполиса и дождя
  const skyBuildingsBack = [
    { x: 10, w: 85, h: 290, sign: null },
    { x: 105, w: 110, h: 360, sign: { text: 'NEO-77', color: '#ec4899', yOffset: 55 } },
    { x: 230, w: 75, h: 260, sign: null },
    { x: 320, w: 130, h: 410, sign: { text: 'CYBER', color: '#38bdf8', yOffset: 70 } },
    { x: 470, w: 95, h: 310, sign: null },
    { x: 580, w: 120, h: 385, sign: { text: 'ARASAKA', color: '#f43f5e', yOffset: 65 } },
    { x: 715, w: 90, h: 275, sign: null },
    { x: 820, w: 130, h: 345, sign: { text: 'SYNTH', color: '#a855f7', yOffset: 50 } }
  ];

  skyBuildingsBack.forEach((b, idx) => {
    b.windows = [];
    const cols = Math.floor((b.w - 18) / 14);
    const rows = Math.floor((b.h - 30) / 18);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const seed = (idx * 37 + r * 13 + c * 7) % 11;
        if (seed < 5) {
          b.windows.push({
            rx: 10 + c * 14,
            ry: 16 + r * 18,
            color: seed === 0 ? '#38bdf8' : (seed === 1 ? '#f43f5e' : '#facc15'),
            alpha: 0.14 + (seed % 3) * 0.08
          });
        }
      }
    }
  });

  const flyingCars = [
    { x: 120, y: 120, speed: 1.8, color: '#38bdf8', size: 16 },
    { x: 780, y: 165, speed: -2.3, color: '#fb7185', size: 18 },
    { x: 430, y: 95, speed: 1.3, color: '#facc15', size: 13 }
  ];

  const rainDrops = Array.from({ length: 65 }, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    len: 10 + Math.random() * 14,
    speed: 9 + Math.random() * 6
  }));

  const keys = {};
  const charKeys = {};

  function resetAllInputs() {
    for (const k in keys) keys[k] = false;
    for (const k in charKeys) charKeys[k] = false;
  }

  window.addEventListener('keydown', (e) => {
    if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
    keys[e.code] = true;
    if (e.key) charKeys[e.key.toLowerCase()] = true;
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
      e.preventDefault();
    }
  }, true);

  window.addEventListener('keyup', (e) => {
    keys[e.code] = false;
    if (e.key) charKeys[e.key.toLowerCase()] = false;
  }, true);

  window.addEventListener('blur', resetAllInputs);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) resetAllInputs();
  });

  function readLocalInput() {
    return {
      left: !!(keys['KeyA'] || keys['ArrowLeft'] || charKeys['a'] || charKeys['ф']),
      right: !!(keys['KeyD'] || keys['ArrowRight'] || charKeys['d'] || charKeys['в']),
      jump: !!(keys['KeyW'] || keys['ArrowUp'] || keys['Space'] || charKeys['w'] || charKeys['ц']),
      down: !!(keys['KeyS'] || keys['ArrowDown'] || charKeys['s'] || charKeys['ы']),
      atk: !!(keys['KeyC'] || keys['c'] || charKeys['с']),
      shoot: !!(keys['KeyV'] || keys['KeyM'] || charKeys['м'] || charKeys['v'] || charKeys['m'] || charKeys['ь']),
      shield: !!(keys['KeyF'] || keys['f'] || charKeys['а']),
      dash: !!(keys['ShiftLeft'] || keys['ShiftRight'] || keys['Shift'])
    };
  }

  let fighters = [];
  let projectiles = [];
  let particles = [];
  let floatingTexts = [];
  let slashEffects = [];
  let shakeTime = 0;
  let shakeIntensity = 0;

  function triggerShake(intensity, duration) {
    shakeIntensity = intensity;
    shakeTime = duration;
  }

  function spawnParticles(x, y, color, count = 12) {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 2 + Math.random() * 6;
      particles.push({
        x, y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: 20 + Math.random() * 15,
        maxLife: 35,
        color,
        size: 3 + Math.random() * 4
      });
    }
  }

  function spawnText(x, y, text, color, size = 18) {
    floatingTexts.push({
      x, y,
      vy: -1.6,
      life: 48,
      maxLife: 48,
      text,
      color,
      size
    });
  }

  function getActiveBotDifficulty() {
    if (gameMode === 'survival' || gameMode === 'practice') {
      return DIFFICULTIES.easy;
    }
    return DIFFICULTIES[currentDifficulty];
  }

  function drawCyberpunkBackground() {
    const skyGrad = ctx.createLinearGradient(0, 0, 0, H);
    skyGrad.addColorStop(0, '#060812');
    skyGrad.addColorStop(0.55, '#111630');
    skyGrad.addColorStop(1, '#1e1035');
    ctx.fillStyle = skyGrad;
    ctx.fillRect(0, 0, W, H);

    const moonGrad = ctx.createRadialGradient(740, 110, 10, 740, 110, 95);
    moonGrad.addColorStop(0, 'rgba(236, 72, 153, 0.35)');
    moonGrad.addColorStop(0.6, 'rgba(56, 189, 248, 0.12)');
    moonGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = moonGrad;
    ctx.beginPath();
    ctx.arc(740, 110, 95, 0, Math.PI * 2);
    ctx.fill();

    for (const b of skyBuildingsBack) {
      const topY = H - b.h;
      ctx.fillStyle = '#0b0f1f';
      ctx.fillRect(b.x, topY, b.w, b.h);

      ctx.fillStyle = 'rgba(56, 189, 248, 0.25)';
      ctx.fillRect(b.x, topY, b.w, 2);

      if (b.w > 100) {
        ctx.strokeStyle = '#1e293b';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(b.x + b.w * 0.5, topY);
        ctx.lineTo(b.x + b.w * 0.5, topY - 28);
        ctx.stroke();

        if (Math.sin(animTick * 0.08 + b.x) > 0) {
          ctx.fillStyle = '#fb7185';
          ctx.beginPath();
          ctx.arc(b.x + b.w * 0.5, topY - 29, 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      for (const win of b.windows) {
        ctx.globalAlpha = win.alpha;
        ctx.fillStyle = win.color;
        ctx.fillRect(b.x + win.rx, topY + win.ry, 7, 10);
      }
      ctx.globalAlpha = 1;

      if (b.sign) {
        const sy = topY + b.sign.yOffset;
        ctx.save();
        ctx.strokeStyle = b.sign.color;
        ctx.shadowColor = b.sign.color;
        ctx.shadowBlur = 10;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(b.x + 12, sy, b.w - 24, 24);

        ctx.fillStyle = b.sign.color;
        ctx.font = '900 11px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(b.sign.text, b.x + b.w / 2, sy + 16);
        ctx.restore();
      }
    }

    for (const car of flyingCars) {
      car.x += car.speed;
      if (car.speed > 0 && car.x > W + 50) car.x = -50;
      if (car.speed < 0 && car.x < -50) car.x = W + 50;

      ctx.save();
      ctx.fillStyle = car.color;
      ctx.shadowColor = car.color;
      ctx.shadowBlur = 8;
      ctx.fillRect(car.x, car.y, car.size, 3);

      ctx.globalAlpha = 0.35;
      const trailX = car.speed > 0 ? car.x - 24 : car.x + car.size;
      ctx.fillRect(trailX, car.y + 1, 24, 1.5);
      ctx.restore();
    }

    ctx.strokeStyle = 'rgba(125, 211, 252, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const d of rainDrops) {
      d.y += d.speed;
      d.x -= 1.2;
      if (d.y > H) {
        d.y = -d.len;
        d.x = Math.random() * W;
      }
      if (d.x < 0) d.x += W;
      ctx.moveTo(d.x, d.y);
      ctx.lineTo(d.x - 2, d.y + d.len);
    }
    ctx.stroke();

    const dangerGrad = ctx.createLinearGradient(0, H - 55, 0, H);
    dangerGrad.addColorStop(0, 'rgba(236, 72, 153, 0)');
    dangerGrad.addColorStop(1, 'rgba(236, 72, 153, 0.28)');
    ctx.fillStyle = dangerGrad;
    ctx.fillRect(0, H - 55, W, 55);
  }

  function drawCyberpunkPlatforms() {
    for (const p of platforms) {
      if (p.main) {
        ctx.fillStyle = '#0c1020';
        ctx.fillRect(p.x + 28, p.y + p.h, 26, H - (p.y + p.h));
        ctx.fillRect(p.x + p.w - 54, p.y + p.h, 26, H - (p.y + p.h));

        ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
        ctx.lineWidth = 2;
        ctx.strokeRect(p.x + 8, p.y - 22, 68, 22);
        ctx.beginPath();
        ctx.moveTo(p.x + 30, p.y - 22); ctx.lineTo(p.x + 30, p.y);
        ctx.moveTo(p.x + 54, p.y - 22); ctx.lineTo(p.x + 54, p.y);
        ctx.stroke();

        ctx.strokeRect(p.x + p.w - 76, p.y - 22, 68, 22);
        ctx.beginPath();
        ctx.moveTo(p.x + p.w - 54, p.y - 22); ctx.lineTo(p.x + p.w - 54, p.y);
        ctx.moveTo(p.x + p.w - 30, p.y - 22); ctx.lineTo(p.x + p.w - 30, p.y);
        ctx.stroke();

        ctx.fillStyle = '#161c30';
        roundRect(ctx, p.x, p.y, p.w, p.h, 4);
        ctx.fill();

        ctx.fillStyle = '#facc15';
        ctx.fillRect(p.x + 6, p.y + 8, 18, 6);
        ctx.fillRect(p.x + p.w - 24, p.y + 8, 18, 6);

        ctx.save();
        ctx.fillStyle = '#38bdf8';
        ctx.shadowColor = '#38bdf8';
        ctx.shadowBlur = 12;
        ctx.fillRect(p.x + 2, p.y, p.w - 4, 3);
        ctx.restore();
      } else {
        ctx.fillStyle = '#192138';
        roundRect(ctx, p.x, p.y, p.w, p.h, 5);
        ctx.fill();

        ctx.save();
        ctx.fillStyle = '#ec4899';
        ctx.shadowColor = '#ec4899';
        ctx.shadowBlur = 10;
        ctx.fillRect(p.x + 6, p.y, p.w - 12, 2.5);
        ctx.restore();

        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(p.x + 8, p.y + 5, 6, 4);
        ctx.fillRect(p.x + p.w - 14, p.y + 5, 6, 4);
      }
    }
  }

  function drawCrescentSlash(ctx, cx, cy, rx, ry, startAngle, endAngle, thickness, color, glowColor, alpha = 1) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = 18;

    const steps = 24;
    ctx.beginPath();

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const ang = startAngle + (endAngle - startAngle) * t;
      const px = cx + Math.cos(ang) * rx;
      const py = cy + Math.sin(ang) * ry;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }

    for (let i = steps; i >= 0; i--) {
      const t = i / steps;
      const ang = startAngle + (endAngle - startAngle) * t;
      const taper = Math.sin(t * Math.PI);
      const innerRx = Math.max(4, rx - thickness * taper);
      const innerRy = Math.max(4, ry - thickness * taper);
      const px = cx + Math.cos(ang) * innerRx;
      const py = cy + Math.sin(ang) * innerRy;
      ctx.lineTo(px, py);
    }

    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();

    ctx.beginPath();
    for (let i = 2; i <= steps - 2; i++) {
      const t = i / steps;
      const ang = startAngle + (endAngle - startAngle) * t;
      const px = cx + Math.cos(ang) * (rx - 2);
      const py = cy + Math.sin(ang) * (ry - 2);
      if (i === 2) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.restore();
  }

  class Fighter {
    constructor({ id, name, team, x, y, facing, isBot = false, isRemote = false }) {
      this.id = id;
      this.name = name;
      this.team = team; // 'blue' | 'red'
      this.spawnX = x;
      this.spawnY = y;
      this.w = 42;
      this.h = 68;
      this.isBot = isBot;
      this.isRemote = isRemote;
      this.lastSyncAt = Date.now();
      this.targetX = x;
      this.targetY = y;
      this.applyTeamTheme(team);
      this.reset(facing);
    }

    applyTeamTheme(team) {
      this.team = team;
      if (team === 'blue') {
        this.color = '#38bdf8';
        this.accentColor = '#0284c7';
        this.armorDark = '#1e293b';
        this.armorMid = '#334155';
      } else {
        this.color = '#fb7185';
        this.accentColor = '#e11d48';
        this.armorDark = '#271722';
        this.armorMid = '#4c1d2e';
      }
    }

    reset(facing) {
      this.x = this.spawnX;
      this.y = this.spawnY;
      this.targetX = this.spawnX;
      this.targetY = this.spawnY;
      this.vx = 0;
      this.vy = 0;
      this.facing = facing;
      this.hp = MAX_HP;

      this.bonusPct = 0;
      this.comboCount = 0;
      this.comboTimer = 0;

      this.punchStage = 0;
      this.punchChainTimer = 0;
      this.atkKeyPressed = false;

      this.isCharging = false;
      this.chargeFrames = 0;
      this.shotCooldown = 0;

      this.downDashing = false;
      this.downDashStartY = this.y;
      this.downDashHit = false;
      this.downDashCooldown = 0;
      this.downKeyPressed = false;

      this.isShielding = false;
      this.shieldBrokenTimer = 0;

      this.grounded = false;
      this.jumpsLeft = 2;
      this.jumpPressed = false;
      this.dashCooldown = 0;
      this.dashTimer = 0;
      this.hitstun = 0;

      this.attack = null;
      this.attackCooldown = 0;

      this.aiTimer = 0;
      this.aiMoveDir = 0;
    }

    getDamageMultiplier() {
      return (100 + this.bonusPct) / 100;
    }

    breakShield(fromRemote = false) {
      this.isShielding = false;
      this.shieldBrokenTimer = SHIELD_BREAK_COOLDOWN;
      this.hitstun = 34;
      this.vx = -this.facing * 5.5;
      this.vy = -3.5;
      this.grounded = false;

      const cx = this.x + this.w / 2;
      const cy = this.y + this.h / 2;
      spawnParticles(cx, cy, '#38bdf8', 24);
      spawnParticles(cx, cy, '#facc15', 14);
      spawnText(cx, this.y - 16, 'ЩИТ СЛОМАН! (7с)', '#fb7185', 18);
      triggerShake(10, 12);
      SFX.shieldBreak();

      if (!fromRemote && gameMode === 'arena' && this.id === myClientId) {
        sendArenaStateNow(true);
      }
    }

    startNormalAttack() {
      if (
        this.attack ||
        this.attackCooldown > 0 ||
        this.hitstun > 0 ||
        this.dashTimer > 0 ||
        this.downDashing ||
        this.isCharging ||
        this.isShielding
      ) return;

      this.punchStage = (this.punchStage % 3) + 1;
      this.punchChainTimer = 42;
      SFX.slash(this.punchStage);

      if (this.punchStage === 1) {
        this.attack = {
          stage: 1,
          timer: 0,
          startup: 4,
          active: 6,
          recovery: 7,
          baseDmg: 18,
          baseKb: 1.4,
          liftY: -1.5,
          w: 56,
          h: 34,
          offsetY: 16,
          hasHit: false
        };
      } else if (this.punchStage === 2) {
        this.attack = {
          stage: 2,
          timer: 0,
          startup: 5,
          active: 6,
          recovery: 8,
          baseDmg: 24,
          baseKb: 6.2,
          liftY: -3.2,
          w: 62,
          h: 38,
          offsetY: 14,
          hasHit: false
        };
      } else {
        this.attack = {
          stage: 3,
          timer: 0,
          startup: 6,
          active: 7,
          recovery: 11,
          baseDmg: 34,
          baseKb: 12.0,
          liftY: -5.8,
          w: 72,
          h: 46,
          offsetY: 10,
          hasHit: false
        };
      }

      if (gameMode === 'arena' && this.id === myClientId) {
        sendArenaStateNow(true);
      }
    }

    startDownDash() {
      if (
        this.grounded ||
        this.downDashing ||
        this.downDashCooldown > 0 ||
        this.hitstun > 0 ||
        this.isShielding
      ) return;

      this.downDashing = true;
      this.downDashStartY = this.y;
      this.downDashHit = false;
      this.downDashCooldown = 32;
      this.attack = null;
      this.vx *= 0.25;
      this.vy = 19.5;
      spawnParticles(this.x + this.w / 2, this.y + this.h / 2, '#facc15', 10);
      SFX.downDashStart();

      if (gameMode === 'arena' && this.id === myClientId) {
        sendArenaStateNow(true);
      }
    }

    releaseEnergyBall() {
      if (!this.isCharging) return;

      const chargeRatio = Math.min(1, this.chargeFrames / MAX_CHARGE_FRAMES);
      const isCharged = chargeRatio >= 0.85;

      this.isCharging = false;
      this.chargeFrames = 0;
      this.shotCooldown = isCharged ? 24 : 14;

      const spawnX = this.facing === 1 ? this.x + this.w + 8 : this.x - 8;
      const spawnY = this.y + this.h * 0.45;
      const projId = `${this.id}_p_${++projSeq}`;

      const proj = {
        id: projId,
        ownerId: this.id,
        team: this.team,
        x: spawnX,
        y: spawnY,
        vx: this.facing * (isCharged ? 11.2 : 9.8),
        radius: isCharged ? 18 : 10,
        baseDmg: isCharged ? 48 : 14,
        baseKb: isCharged ? 9.5 : 2.2,
        isCharged,
        color: isCharged ? '#facc15' : this.color,
        life: 95
      };

      projectiles.push(proj);

      if (gameMode === 'arena' && this.id === myClientId) {
        publishRoomMsg('events', { type: 'spawn_proj', proj }, false, 1);
      }

      this.vx -= this.facing * (isCharged ? 3.2 : 1.2);
      if (isCharged) triggerShake(5, 6);
      SFX.shoot(isCharged);
    }

    dash() {
      if (this.dashCooldown > 0 || this.hitstun > 0 || this.attack || this.downDashing || this.isShielding) return;
      this.dashTimer = 9;
      this.dashCooldown = 45;
      this.vx = this.facing * 13;
      this.vy = 0;
      spawnParticles(this.x + this.w / 2, this.y + this.h / 2, this.color, 8);
      SFX.dash();
    }

    jump() {
      if (this.jumpsLeft > 0 && this.hitstun <= 0 && !this.downDashing && !this.isShielding) {
        this.vy = -13.2;
        this.grounded = false;
        this.jumpsLeft--;
        spawnParticles(this.x + this.w / 2, this.y + this.h, '#94a3b8', 6);
        SFX.jump();
      }
    }

    getAttackHitbox() {
      if (!this.attack) return null;
      const a = this.attack;
      if (a.timer < a.startup || a.timer >= a.startup + a.active) return null;

      const hx = this.facing === 1 ? this.x + this.w - 4 : this.x - a.w + 4;
      const hy = this.y + a.offsetY;
      return { x: hx, y: hy, w: a.w, h: a.h };
    }

    applyInput(inp) {
      if (
        inp.shield &&
        this.shieldBrokenTimer <= 0 &&
        this.hitstun <= 0 &&
        !this.downDashing &&
        this.dashTimer <= 0
      ) {
        this.isShielding = true;
        this.attack = null;
        this.isCharging = false;
        this.chargeFrames = 0;
      } else {
        this.isShielding = false;
      }

      if (!this.isShielding) {
        if (inp.shoot) {
          if (!this.isCharging && this.shotCooldown <= 0 && this.hitstun <= 0 && !this.downDashing) {
            this.attack = null;
            this.isCharging = true;
            this.chargeFrames = 0;
          }
          if (this.isCharging) {
            this.chargeFrames = Math.min(MAX_CHARGE_FRAMES, this.chargeFrames + 1);
          }
        } else if (this.isCharging) {
          this.releaseEnergyBall();
        }
      }

      if (this.hitstun <= 0 && this.dashTimer <= 0 && !this.downDashing) {
        if (this.isShielding) {
          if (inp.left) this.facing = -1;
          if (inp.right) this.facing = 1;
        } else {
          const moveSpeed = this.attack ? 0.35 : 1.05;
          if (inp.left) {
            this.vx -= moveSpeed;
            if (!this.attack) this.facing = -1;
          }
          if (inp.right) {
            this.vx += moveSpeed;
            if (!this.attack) this.facing = 1;
          }
        }
      }

      if (inp.jump && !this.jumpPressed) {
        this.jump();
        this.jumpPressed = true;
      }
      if (!inp.jump) this.jumpPressed = false;

      if (inp.down && !this.downKeyPressed) {
        this.startDownDash();
        this.downKeyPressed = true;
      }
      if (!inp.down) this.downKeyPressed = false;

      if (inp.dash) this.dash();

      if (inp.atk && !this.atkKeyPressed) {
        this.startNormalAttack();
        this.atkKeyPressed = true;
      }
      if (!inp.atk) this.atkKeyPressed = false;
    }

    updateBot(enemies) {
      if (this.hitstun > 0 || enemies.length === 0) return;

      const target = enemies[0];
      const cfg = getActiveBotDifficulty();
      const dx = (target.x + target.w / 2) - (this.x + this.w / 2);
      const dy = (target.y + target.h / 2) - (this.y + this.h / 2);
      const dist = Math.abs(dx);

      const incomingSmallOrb = projectiles.find(p =>
        p.team !== this.team &&
        !p.isCharged &&
        Math.abs(p.x - (this.x + this.w / 2)) < 175 &&
        Math.sign(p.vx) === Math.sign((this.x + this.w / 2) - p.x)
      );

      const dangerBreakNearby =
        (dist < 95 && (target.attack || target.downDashing)) ||
        projectiles.some(p => p.team !== this.team && p.isCharged && Math.abs(p.x - (this.x + this.w / 2)) < 220);

      if (this.shieldBrokenTimer <= 0 && !this.isCharging && !this.attack && !this.downDashing) {
        if (incomingSmallOrb && !dangerBreakNearby && Math.random() < cfg.shieldChance) {
          this.isShielding = true;
          this.aiMoveDir = 0;
          return;
        } else if (this.isShielding && (!incomingSmallOrb || dangerBreakNearby)) {
          this.isShielding = false;
        }
      } else {
        this.isShielding = false;
      }

      if (this.isCharging) {
        this.chargeFrames++;
        this.facing = Math.sign(dx) || this.facing;
        if (dist < 180) {
          this.aiMoveDir = -this.facing;
        } else {
          this.aiMoveDir = 0;
        }
        if (this.chargeFrames >= MAX_CHARGE_FRAMES || dist < 110) {
          this.releaseEnergyBall();
        }
      }

      this.aiTimer--;
      if (this.aiTimer <= 0) {
        this.aiTimer = cfg.thinkMin + Math.floor(Math.random() * cfg.thinkRand);

        if (this.x < 190) {
          this.aiMoveDir = 1;
          if (this.jumpsLeft > 0 && this.vy > 0) this.jump();
        } else if (this.x + this.w > 770) {
          this.aiMoveDir = -1;
          if (this.jumpsLeft > 0 && this.vy > 0) this.jump();
        } else if (!this.isCharging && dist > 230 && this.shotCooldown <= 0 && Math.random() < cfg.shootChance) {
          this.facing = Math.sign(dx) || this.facing;
          if (Math.random() < cfg.chargeChance) {
            this.isCharging = true;
            this.chargeFrames = 1;
          } else {
            this.isCharging = true;
            this.chargeFrames = 2;
            this.releaseEnergyBall();
          }
        } else if (dist > 78) {
          this.aiMoveDir = Math.random() < cfg.chaseChance ? Math.sign(dx) : 0;
          if (this.aiMoveDir !== 0 && dist > 220 && Math.random() < cfg.dashChance) {
            this.facing = this.aiMoveDir;
            this.dash();
          }
          if (dy < -70 && this.grounded && Math.random() < 0.5) {
            this.jump();
          }
          if (!this.grounded && dy > 75 && dist < 55 && Math.random() < cfg.jumpAttackChance) {
            this.startDownDash();
          }
        } else if (!this.isCharging) {
          this.aiMoveDir = 0;
          this.facing = Math.sign(dx) || this.facing;
          if (Math.random() < cfg.attackChance) {
            this.startNormalAttack();
          } else if (Math.random() < cfg.dashChance) {
            this.facing = -this.facing;
            this.dash();
          }
        }
      }

      if (this.dashTimer <= 0 && !this.attack && !this.downDashing && !this.isShielding) {
        this.vx += this.aiMoveDir * cfg.moveSpeed;
        if (this.aiMoveDir !== 0 && !this.isCharging) this.facing = this.aiMoveDir;
      }
    }

    update(allFighters) {
      // Удалённый игрок в Арене интерполируется с учётом его текущей скорости
      if (this.isRemote) {
        this.targetX += this.vx * 0.5;
        this.targetY += this.vy * 0.5;
        const dx = this.targetX - this.x;
        const dy = this.targetY - this.y;
        if (Math.hypot(dx, dy) > 150) {
          this.x = this.targetX;
          this.y = this.targetY;
        } else {
          this.x += dx * 0.45;
          this.y += dy * 0.45;
        }
        if (this.hitstun > 0) this.hitstun--;
        if (this.shieldBrokenTimer > 0) this.shieldBrokenTimer--;
        if (this.attack) {
          this.attack.timer++;
          const totalFrames = this.attack.startup + this.attack.active + this.attack.recovery;
          if (this.attack.timer >= totalFrames) this.attack = null;
        }
        return;
      }

      if (this.hp <= 0 && gameMode === 'arena') return;

      if (this.comboTimer > 0) {
        this.comboTimer--;
        if (this.comboTimer === 0) {
          this.comboCount = 0;
        }
      }

      if (this.punchChainTimer > 0) {
        this.punchChainTimer--;
        if (this.punchChainTimer === 0) {
          this.punchStage = 0;
        }
      }

      if (this.dashCooldown > 0) this.dashCooldown--;
      if (this.downDashCooldown > 0) this.downDashCooldown--;
      if (this.attackCooldown > 0) this.attackCooldown--;
      if (this.shotCooldown > 0) this.shotCooldown--;
      if (this.shieldBrokenTimer > 0) this.shieldBrokenTimer--;

      const enemies = allFighters.filter(f => f.team !== this.team && f.hp > 0);

      if (this.isBot) {
        this.updateBot(enemies);
      } else if (this.id === myClientId) {
        this.applyInput(readLocalInput());
      }

      if (this.dashTimer > 0) {
        this.dashTimer--;
      } else if (this.downDashing) {
        if (Math.random() < 0.7) {
          spawnParticles(this.x + this.w / 2, this.y + this.h / 2, '#facc15', 2);
        }
      } else {
        this.vy += GRAVITY;
        this.vx *= this.grounded ? 0.80 : 0.90;
      }

      if (this.hitstun > 0) this.hitstun--;

      const prevBottom = this.y + this.h;
      this.x += this.vx;
      this.y += this.vy;

      // Попадание ударом сверху (S)
      if (this.downDashing && !this.downDashHit) {
        for (const opp of enemies) {
          if (rectsOverlap(this, opp)) {
            this.downDashHit = true;
            this.downDashing = false;
            this.vy = -10.5;
            this.jumpsLeft = 1;

            const fallDistance = Math.max(0, this.y - this.downDashStartY);
            const heightRatio = Math.min(1, fallDistance / 340);
            const scaledBaseDmg = Math.round(52 + heightRatio * 48);
            const scaledBaseKb = 10.5 + heightRatio * 5.5;
            const bonusPctGain = PCT_GAIN_PER_HIT + Math.round(heightRatio * 18);

            slashEffects.push({
              x: this.x + this.w / 2,
              y: this.y + this.h,
              rx: 50 + heightRatio * 16,
              ry: 34 + heightRatio * 10,
              startAngle: 0.1 * Math.PI,
              endAngle: 0.9 * Math.PI,
              thickness: 18,
              color: '#fef08a',
              glowColor: '#facc15',
              life: 12,
              maxLife: 12
            });

            if (opp.isShielding) {
              if (opp.isRemote) {
                publishRoomMsg('events', { type: 'break_shield', hitId: `${myClientId}_${Date.now()}_${Math.random()}`, targetId: opp.id }, false, 1);
              }
              opp.breakShield(opp.isRemote);
            } else {
              SFX.downSlamHit(heightRatio);
              this.applyHitToTarget(opp, {
                baseDmg: scaledBaseDmg,
                baseKb: scaledBaseKb,
                liftY: -5.8 - heightRatio * 2.2,
                hitColor: '#facc15',
                label: heightRatio >= 0.45 ? `МЕГА-УДАР СВЕРХУ (x${(1 + heightRatio).toFixed(1)})` : 'УДАР СВЕРХУ',
                pctGain: bonusPctGain,
                silentHitSound: true
              });
            }
            break;
          }
        }
      }

      this.grounded = false;
      if (this.vy >= 0) {
        for (const p of platforms) {
          const withinX = this.x + this.w > p.x + 4 && this.x < p.x + p.w - 4;
          if (withinX && prevBottom <= p.y + 10 && this.y + this.h >= p.y) {
            this.y = p.y - this.h;
            this.vy = 0;
            this.grounded = true;
            this.jumpsLeft = 2;

            if (this.downDashing) {
              this.downDashing = false;
              slashEffects.push({
                x: this.x + this.w / 2,
                y: this.y + this.h - 4,
                rx: 48,
                ry: 24,
                startAngle: 0.08 * Math.PI,
                endAngle: 0.92 * Math.PI,
                thickness: 14,
                color: '#fef08a',
                glowColor: '#facc15',
                life: 9,
                maxLife: 9
              });
              spawnParticles(this.x + this.w / 2, this.y + this.h, '#facc15', 10);
              triggerShake(4, 5);
            }
            break;
          }
        }
      }

      if (this.y > H + 40) {
        this.handleRingOut();
      }

      if (this.attack) {
        this.attack.timer++;
        const hitbox = this.getAttackHitbox();
        if (hitbox && !this.attack.hasHit) {
          for (const opp of enemies) {
            if (rectsOverlap(hitbox, opp)) {
              this.attack.hasHit = true;
              if (opp.isShielding) {
                if (opp.isRemote) {
                  publishRoomMsg('events', { type: 'break_shield', hitId: `${myClientId}_${Date.now()}_${Math.random()}`, targetId: opp.id }, false, 1);
                }
                opp.breakShield(opp.isRemote);
              } else {
                this.applyHitToTarget(opp, {
                  baseDmg: this.attack.baseDmg,
                  baseKb: this.attack.baseKb,
                  liftY: this.attack.liftY,
                  hitColor: this.color,
                  label: this.attack.stage === 3 ? 'ФИНИШЕР!' : null
                });
              }
              break;
            }
          }
        }

        const totalFrames = this.attack.startup + this.attack.active + this.attack.recovery;
        if (this.attack.timer >= totalFrames) {
          this.attack = null;
          this.attackCooldown = 3;
        }
      }
    }

    applyHitToTarget(target, {
      baseDmg,
      baseKb,
      liftY = -3.5,
      dir = this.facing,
      hitColor = this.color,
      label = null,
      pctGain = PCT_GAIN_PER_HIT,
      silentHitSound = false
    }) {
      this.comboCount++;
      this.comboTimer = COMBO_TIMEOUT;
      this.bonusPct += pctGain;

      const multiplier = this.getDamageMultiplier();
      const finalDamage = Math.round(baseDmg * multiplier);
      const knockbackPower = baseKb * multiplier;

      if (!silentHitSound) {
        SFX.hit(finalDamage >= 34);
      }

      if (gameMode === 'practice') {
        if (this.id === myClientId) practiceTotalDamage += finalDamage;
      } else if (!target.isRemote) {
        target.hp = Math.max(0, target.hp - finalDamage);
      }

      const prevTargetBonus = target.bonusPct;
      if (!target.isRemote) {
        target.bonusPct = Math.max(0, target.bonusPct - PCT_LOSS_ON_HIT);
        target.comboCount = 0;
        target.comboTimer = 0;
        target.attack = null;
        target.isCharging = false;
        target.chargeFrames = 0;
        target.downDashing = false;
        target.isShielding = false;

        target.vx = dir * knockbackPower;
        target.vy = Math.min(-1.2, liftY * (0.85 + (multiplier - 1) * 0.45));
        target.grounded = false;
        target.hitstun = Math.min(28, 9 + Math.floor(multiplier * 4));
      } else if (gameMode === 'arena' && this.id === myClientId) {
        publishRoomMsg('events', {
          type: 'hit_target',
          hitId: `${myClientId}_${Date.now()}_${Math.random()}`,
          attackerId: myClientId,
          targetId: target.id,
          damage: finalDamage,
          kbX: dir * knockbackPower,
          kbY: Math.min(-1.2, liftY * (0.85 + (multiplier - 1) * 0.45)),
          hitstun: Math.min(28, 9 + Math.floor(multiplier * 4)),
          hitColor,
          label
        }, false, 1);
      }

      const hitX = target.x + target.w / 2;
      const hitY = target.y + target.h / 2;
      spawnParticles(hitX, hitY, hitColor, 16);

      const dmgText = label ? `${label} -${finalDamage} (+${this.bonusPct}%)` : `-${finalDamage} (+${this.bonusPct}%)`;
      spawnText(hitX, target.y - 12, dmgText, '#facc15', 16);

      if (!target.isRemote && prevTargetBonus > target.bonusPct) {
        spawnText(hitX, target.y + 12, `-${prevTargetBonus - target.bonusPct}% бонуса`, '#fb7185', 13);
      }
      triggerShake(Math.min(13, 2.5 + knockbackPower * 0.45), 8);

      if (gameMode !== 'practice' && !target.isRemote && target.hp <= 0) {
        if (gameMode === 'survival' && target.isBot) {
          handleSurvivalBotKilled(target);
        } else if (gameMode === 'arena') {
          sendArenaStateNow(true);
          checkArenaVictory();
        } else {
          endGame(this.isBot ? 'БОТ ПОБЕДИЛ!' : 'ТЫ ПОБЕДИЛ!');
        }
      }
    }

    handleRingOut() {
      this.comboCount = 0;
      this.comboTimer = 0;
      this.bonusPct = 0;
      this.punchStage = 0;
      this.attack = null;
      this.isCharging = false;
      this.chargeFrames = 0;
      this.downDashing = false;
      this.isShielding = false;
      this.hitstun = 15;

      this.x = W / 2 - this.w / 2 + (this.team === 'red' ? 80 : -80);
      this.y = 60;
      this.vx = 0;
      this.vy = 0;
      this.jumpsLeft = 2;

      spawnText(this.x + this.w / 2, 130, 'ПАДЕНИЕ! БОНУС +0%', '#f87171', 20);
      triggerShake(8, 12);
      SFX.ringOut();
    }

    draw() {
      if (this.hp <= 0 && gameMode === 'arena') return;
      ctx.save();

      const cx = this.x + this.w / 2;
      const cy = this.y + this.h / 2;
      const speed = Math.abs(this.vx);
      const isFlash = this.hitstun > 0 && this.hitstun % 4 < 2;

      if (this.bonusPct >= 50) {
        const auraGrad = ctx.createRadialGradient(cx, cy, 8, cx, cy, 46);
        auraGrad.addColorStop(0, this.color + '44');
        auraGrad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = auraGrad;
        ctx.beginPath();
        ctx.arc(cx, cy, 46, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.save();
      ctx.translate(cx, cy);
      const leanAngle = this.downDashing
        ? 0
        : Math.max(-0.22, Math.min(0.22, this.vx * 0.025));
      ctx.rotate(leanAngle);
      ctx.scale(this.facing, 1);

      // Шарф
      const wave = Math.sin(animTick * 0.22 + (this.team === 'red' ? 2 : 0)) * 4 + Math.min(10, speed * 1.1);
      ctx.beginPath();
      ctx.moveTo(-6, -15);
      ctx.quadraticCurveTo(-24 - wave * 0.5, -10 + wave * 0.3, -32 - wave, 4 + Math.cos(animTick * 0.2) * 3);
      ctx.lineTo(-22 - wave * 0.6, 12 + wave * 0.2);
      ctx.quadraticCurveTo(-14, 2, -6, -6);
      ctx.closePath();
      ctx.fillStyle = isFlash ? '#ffffff' : this.accentColor;
      ctx.fill();

      // Ноги
      const stride = this.grounded && speed > 0.6 ? Math.sin(animTick * 0.35) * 9 : (this.grounded ? 0 : 6);
      ctx.lineCap = 'round';
      ctx.lineWidth = 7;

      ctx.strokeStyle = isFlash ? '#e2e8f0' : this.armorDark;
      ctx.beginPath();
      ctx.moveTo(-4, 12);
      ctx.lineTo(-7 - stride, 31);
      ctx.stroke();

      ctx.strokeStyle = isFlash ? '#ffffff' : this.armorMid;
      ctx.beginPath();
      ctx.moveTo(4, 12);
      ctx.lineTo(7 + stride, 31);
      ctx.stroke();

      // Броня торса
      ctx.fillStyle = isFlash ? '#ffffff' : this.armorDark;
      roundRect(ctx, -13, -14, 26, 28, 7);
      ctx.fill();

      ctx.fillStyle = isFlash ? '#ffffff' : this.armorMid;
      roundRect(ctx, -10, -12, 21, 18, 5);
      ctx.fill();

      // Энергоядро
      ctx.fillStyle = isFlash ? '#ffffff' : this.color;
      ctx.shadowColor = this.color;
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.arc(3, -4, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;

      // Наплечник
      ctx.fillStyle = isFlash ? '#ffffff' : this.color;
      ctx.beginPath();
      ctx.arc(-4, -12, 8, Math.PI, Math.PI * 2);
      ctx.fill();

      // Шлем и гребень
      ctx.fillStyle = isFlash ? '#ffffff' : this.armorMid;
      roundRect(ctx, -12, -33, 24, 20, 8);
      ctx.fill();

      ctx.fillStyle = isFlash ? '#ffffff' : this.accentColor;
      ctx.beginPath();
      ctx.moveTo(-8, -33);
      ctx.lineTo(-15, -39);
      ctx.lineTo(2, -33);
      ctx.closePath();
      ctx.fill();

      // Визор
      ctx.fillStyle = isFlash ? '#0d0f17' : this.color;
      ctx.shadowColor = this.color;
      ctx.shadowBlur = 10;
      roundRect(ctx, 1, -26, 11, 5, 2.5);
      ctx.fill();
      ctx.shadowBlur = 0;

      // Кибер-клинок
      let swordAngle = -0.65;
      let handX = 6;
      let handY = 2;

      if (this.isShielding) {
        swordAngle = -1.45;
        handX = 11;
        handY = 0;
      } else if (this.downDashing) {
        swordAngle = Math.PI / 2;
        handX = 0;
        handY = 12;
      } else if (this.isCharging) {
        swordAngle = -2.3;
        handX = -4;
        handY = -2;
      } else if (this.attack) {
        const progress = this.attack.timer / (this.attack.startup + this.attack.active + this.attack.recovery);
        if (this.attack.stage === 1) {
          swordAngle = -1.2 + progress * 2.3;
        } else if (this.attack.stage === 2) {
          swordAngle = 1.1 - progress * 2.3;
        } else {
          swordAngle = -1.5 + progress * 2.8;
        }
        handX = 12;
        handY = 0;
      }

      ctx.save();
      ctx.translate(handX, handY);
      ctx.rotate(swordAngle);

      ctx.fillStyle = '#334155';
      ctx.fillRect(-4, -2.5, 10, 5);
      ctx.fillStyle = '#facc15';
      ctx.fillRect(5, -6, 3, 12);

      const bladeLen = this.attack && this.attack.stage === 3 ? 42 : 34;
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = this.downDashing ? '#facc15' : this.color;
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.moveTo(8, -2.5);
      ctx.lineTo(8 + bladeLen, 0);
      ctx.lineTo(8, 2.5);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.restore();

      ctx.restore();

      // Энергощит
      if (this.isShielding) {
        const pulse = Math.sin(animTick * 0.25) * 2;
        const shieldRadius = 42 + pulse;
        ctx.save();
        const shieldGrad = ctx.createRadialGradient(cx, cy, 12, cx, cy, shieldRadius);
        shieldGrad.addColorStop(0, 'rgba(56, 189, 248, 0.08)');
        shieldGrad.addColorStop(0.75, 'rgba(56, 189, 248, 0.28)');
        shieldGrad.addColorStop(1, 'rgba(186, 230, 253, 0.72)');

        ctx.beginPath();
        ctx.arc(cx, cy, shieldRadius, 0, Math.PI * 2);
        ctx.fillStyle = shieldGrad;
        ctx.fill();

        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#7dd3fc';
        ctx.shadowColor = '#38bdf8';
        ctx.shadowBlur = 16;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, shieldRadius - 6, -0.35 * Math.PI, 0.35 * Math.PI);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      }

      // Свечение удара вниз
      if (this.downDashing) {
        const pulse = Math.sin(animTick * 0.6) * 3;
        drawCrescentSlash(
          ctx,
          cx,
          this.y + this.h - 6,
          36 + pulse,
          26 + pulse,
          0.12 * Math.PI,
          0.88 * Math.PI,
          14,
          '#fef08a',
          '#facc15',
          0.92
        );
      }

      // Дуги взмахов меча
      if (this.attack) {
        const a = this.attack;
        const hitbox = this.getAttackHitbox();
        if (hitbox) {
          const activeProgress = (a.timer - a.startup) / a.active;
          const alpha = Math.max(0.25, 1 - activeProgress * 0.55);

          const slashCx = this.facing === 1 ? this.x + this.w - 10 : this.x + 10;
          const slashCy = this.y + a.offsetY + a.h * 0.5;
          const rx = a.w + 8;
          const ry = a.h * 0.85 + 8;

          let startAng, endAng;
          if (this.facing === 1) {
            if (a.stage === 1) {
              startAng = -0.42 * Math.PI;
              endAng = 0.35 * Math.PI;
            } else if (a.stage === 2) {
              startAng = 0.42 * Math.PI;
              endAng = -0.38 * Math.PI;
            } else {
              startAng = -0.52 * Math.PI;
              endAng = 0.48 * Math.PI;
            }
          } else {
            if (a.stage === 1) {
              startAng = 1.42 * Math.PI;
              endAng = 0.65 * Math.PI;
            } else if (a.stage === 2) {
              startAng = 0.58 * Math.PI;
              endAng = 1.38 * Math.PI;
            } else {
              startAng = 1.52 * Math.PI;
              endAng = 0.52 * Math.PI;
            }
          }

          const slashColor = a.stage === 3 ? '#fef08a' : (a.stage === 2 ? '#bae6fd' : '#e0f2fe');
          const slashGlow = a.stage === 3 ? '#facc15' : this.color;
          const thickness = a.stage === 3 ? 20 : (a.stage === 2 ? 16 : 13);

          drawCrescentSlash(ctx, slashCx, slashCy, rx, ry, startAng, endAng, thickness, slashColor, slashGlow, alpha);
        }
      }

      // Зарядка энергошара
      if (this.isCharging) {
        const ratio = Math.min(1, this.chargeFrames / MAX_CHARGE_FRAMES);
        const orbX = this.facing === 1 ? this.x + this.w + 14 : this.x - 14;
        const orbY = this.y + this.h * 0.45;
        const orbR = 8 + ratio * 12;

        ctx.beginPath();
        ctx.arc(orbX, orbY, orbR, 0, Math.PI * 2);
        ctx.fillStyle = ratio >= 0.85 ? '#facc15' : this.color;
        ctx.shadowColor = ratio >= 0.85 ? '#facc15' : this.color;
        ctx.shadowBlur = 15;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(orbX, orbY, orbR * 0.45, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      // Надписи над головой
      ctx.font = 'bold 13px sans-serif';
      ctx.textAlign = 'center';

      if (gameMode === 'arena') {
        ctx.fillStyle = this.color;
        ctx.fillText(`${this.name} (${this.hp})`, cx, this.y - 28);
      }

      if (this.shieldBrokenTimer > 0) {
        const secLeft = (this.shieldBrokenTimer / 60).toFixed(1);
        ctx.fillStyle = '#fb7185';
        ctx.fillText(`+${this.bonusPct}% | ЩИТ ${secLeft}с`, cx, this.y - 14);
      } else {
        ctx.fillStyle = this.bonusPct > 0 ? '#facc15' : '#94a3b8';
        ctx.fillText(`+${this.bonusPct}%`, cx, this.y - 14);
      }

      ctx.restore();
    }
  }

  function rectsOverlap(a, b) {
    return a.x < b.x + b.w &&
           a.x + a.w > b.x &&
           a.y < b.y + b.h &&
           a.y + a.h > b.y;
  }

  function circleRectOverlap(circle, rect) {
    const closestX = Math.max(rect.x, Math.min(circle.x, rect.x + rect.w));
    const closestY = Math.max(rect.y, Math.min(circle.y, rect.y + rect.h));
    const dx = circle.x - closestX;
    const dy = circle.y - closestY;
    return (dx * dx + dy * dy) <= (circle.radius * circle.radius);
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // Элементы интерфейса и меню
  const hud = document.getElementById('hud');
  const p1NameLabel = document.getElementById('p1-name-label');
  const p1HpText = document.getElementById('p1-hp-text');
  const p1HpBarBg = document.getElementById('p1-hp-bar-bg');
  const p1HpBar = document.getElementById('p1-hp-bar');
  const p1Mult = document.getElementById('p1-mult');
  const p1Combo = document.getElementById('p1-combo');
  const p1Shield = document.getElementById('p1-shield');

  const centerHud = document.getElementById('center-hud');
  const centerMainStat = document.getElementById('center-main-stat');
  const centerSubStat = document.getElementById('center-sub-stat');
  const hudMenuBtn = document.getElementById('hud-menu-btn');

  const botNameLabel = document.getElementById('bot-name-label');
  const botHpText = document.getElementById('bot-hp-text');
  const botHpBarBg = document.getElementById('bot-hp-bar-bg');
  const botHpBar = document.getElementById('bot-hp-bar');
  const botMult = document.getElementById('bot-mult');
  const botCombo = document.getElementById('bot-combo');
  const botShield = document.getElementById('bot-shield');

  const startMenu = document.getElementById('start-menu');
  const startBtn = document.getElementById('start-btn');
  const modeButtons = document.querySelectorAll('.mode-btn');
  const diffButtons = document.querySelectorAll('.diff-btn');

  const duelSettings = document.getElementById('duel-settings');
  const arenaSettings = document.getElementById('arena-settings');
  const survivalSettings = document.getElementById('survival-settings');
  const practiceSettings = document.getElementById('practice-settings');
  const menuSurvivalBest = document.getElementById('menu-survival-best');

  // Элементы Онлайн Арены
  const nickInput = document.getElementById('player-nick-input');
  const roomInput = document.getElementById('room-name-input');
  const arenaConnectView = document.getElementById('arena-connect-view');
  const arenaLobbyView = document.getElementById('arena-lobby-view');
  const arenaStatus = document.getElementById('arena-status');
  const blueTeamList = document.getElementById('blue-team-list');
  const redTeamList = document.getElementById('red-team-list');

  const overlay = document.getElementById('overlay');
  const winnerText = document.getElementById('winner-text');
  const gameoverStats = document.getElementById('gameover-stats');
  const restartBtn = document.getElementById('restart-btn');
  const menuBtn = document.getElementById('menu-btn');

  nickInput.value = sanitizeNick(localStorage.getItem('scf_player_nick') || 'Боец_' + Math.floor(100 + Math.random() * 900));
  menuSurvivalBest.textContent = survivalBest;

  // Выбор режима в главном меню
  modeButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      modeButtons.forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      gameMode = btn.dataset.mode;

      duelSettings.style.display = gameMode === 'duel' ? 'flex' : 'none';
      arenaSettings.style.display = gameMode === 'arena' ? 'flex' : 'none';
      survivalSettings.style.display = gameMode === 'survival' ? 'flex' : 'none';
      practiceSettings.style.display = gameMode === 'practice' ? 'flex' : 'none';
      menuSurvivalBest.textContent = survivalBest;
    });
  });

  // Выбор сложности для дуэли
  diffButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      diffButtons.forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      currentDifficulty = btn.dataset.diff;
    });
  });

  // --- Логика Распределённой Арены (MQTT + локальный BroadcastChannel) ---
  function setArenaStatus(msg, isErr = false) {
    arenaStatus.textContent = msg;
    arenaStatus.style.color = isErr ? '#fb7185' : '#facc15';
  }

  function setArenaButtonsDisabled(disabled) {
    document.getElementById('create-room-btn').disabled = disabled;
    document.getElementById('join-room-btn').disabled = disabled;
  }

  // Единая отправка в оба канала: локальный канал браузера (мгновенно для 2 окон) + облако MQTT (по сети)
  function publishRoomMsg(channel, payload, retain = false, qos = 0) {
    if (!currentRoomName) return;
    const topic = `${TOPIC_PREFIX}${currentRoomName}/${channel}`;
    const raw = JSON.stringify(payload);

    if (localBus) {
      try {
        localBus.postMessage({ topic, raw });
      } catch (e) {}
    }

    if (mqttClient && mqttClient.connected) {
      try {
        mqttClient.publish(topic, raw, { qos, retain });
      } catch (e) {}
    }
  }

  function renderLobby() {
    blueTeamList.innerHTML = '';
    redTeamList.innerHTML = '';
    Object.values(lobbyPlayers).forEach(p => {
      const chip = document.createElement('div');
      chip.className = 'player-chip';

      const nameSpan = document.createElement('span');
      nameSpan.textContent = sanitizeNick(p.nick) + (p.id === myClientId ? ' (Вы)' : '');

      const badgeSpan = document.createElement('span');
      badgeSpan.style.color = p.inBattle ? '#34d399' : '#facc15';
      badgeSpan.textContent = p.inBattle ? '⚔ В БОЮ' : 'В ЛОББИ';

      chip.appendChild(nameSpan);
      chip.appendChild(badgeSpan);

      if (p.team === 'blue') blueTeamList.appendChild(chip);
      else redTeamList.appendChild(chip);
    });
  }

  // Публикуем свой статус в комнате (qos: 1 + retain: true, чтобы смена команды и вход в бой доходили 100%)
  function publishMyPresence() {
    if (!currentRoomName) return;
    const me = lobbyPlayers[myClientId];
    if (!me) return;
    me.lastSeen = Date.now();
    publishRoomMsg(
      `presence/${myClientId}`,
      {
        id: myClientId,
        nick: me.nick,
        team: me.team,
        inBattle: !!me.inBattle
      },
      true,
      1
    );
  }

  // Отправка состояния нашего бойца (не чаще 10 раз в сек в MQTT, но мгновенно при изменении действий или локально)
  function sendArenaStateNow(force = false) {
    if (gameMode !== 'arena' || gameState !== 'playing' || !currentRoomName) return;
    const myF = fighters.find(f => f.id === myClientId);
    if (!myF) return;

    const payload = {
      id: myF.id,
      name: myF.name,
      team: myF.team,
      x: Math.round(myF.x * 10) / 10,
      y: Math.round(myF.y * 10) / 10,
      vx: Math.round(myF.vx * 10) / 10,
      vy: Math.round(myF.vy * 10) / 10,
      facing: myF.facing,
      hp: myF.hp,
      bonusPct: myF.bonusPct,
      comboCount: myF.comboCount,
      isShielding: myF.isShielding,
      shieldBrokenTimer: myF.shieldBrokenTimer,
      isCharging: myF.isCharging,
      chargeFrames: myF.chargeFrames,
      downDashing: myF.downDashing,
      hitstun: myF.hitstun,
      attack: myF.attack
    };

    const topic = `${TOPIC_PREFIX}${currentRoomName}/state/${myClientId}`;
    const raw = JSON.stringify(payload);

    // В локальный канал между окнами на одном ПК шлём без задержек (60 FPS)
    if (localBus) {
      try {
        localBus.postMessage({ topic, raw });
      } catch (e) {}
    }

    // В облачный MQTT шлём с троттлингом (до 10 раз/сек), чтобы публичный брокер не резал пакеты за спам
    const now = Date.now();
    const stateHash = `${payload.x}_${payload.y}_${payload.facing}_${payload.hp}_${payload.isShielding}_${payload.isCharging}_${payload.downDashing}_${payload.attack ? payload.attack.stage : 0}`;
    if (mqttClient && mqttClient.connected) {
      if (force || (stateHash !== lastSentStateHash && now - lastSentStateTime >= 90) || now - lastSentStateTime >= 450) {
        lastSentStateHash = stateHash;
        lastSentStateTime = now;
        try {
          mqttClient.publish(topic, raw, { qos: 0, retain: false });
        } catch (e) {}
      }
    }
  }

  function ensureRemoteFighter(info) {
    if (!info || info.id === myClientId) return null;
    let f = fighters.find(item => item.id === info.id);
    const team = info.team === 'red' ? 'red' : 'blue';
    if (!f) {
      const isBlue = team === 'blue';
      f = new Fighter({
        id: info.id,
        name: sanitizeNick(info.nick || info.name || 'Боец'),
        team,
        x: info.x ?? (isBlue ? 260 : 660),
        y: info.y ?? 200,
        facing: info.facing ?? (isBlue ? 1 : -1),
        isBot: false,
        isRemote: true
      });
      if (typeof info.hp === 'number') f.hp = info.hp;
      fighters.push(f);
    } else {
      if (f.team !== team) f.applyTeamTheme(team);
      if (info.nick || info.name) f.name = sanitizeNick(info.nick || info.name);
    }
    f.lastSyncAt = Date.now();
    return f;
  }

  function removeFighterFromArena(playerId) {
    const idx = fighters.findIndex(f => f.id === playerId);
    if (idx !== -1) fighters.splice(idx, 1);
  }

  // Единый обработчик входящих сообщений (и из MQTT, и из BroadcastChannel)
  function handleIncomingNetworkMessage(topic, raw) {
    // Пустое retained-сообщение означает, что игрок вышел
    if (!raw) {
      const parts = topic.split('/');
      const leftId = parts[parts.length - 1];
      if (leftId && lobbyPlayers[leftId]) {
        delete lobbyPlayers[leftId];
        removeFighterFromArena(leftId);
        if (arenaLobbyView.style.display === 'flex') renderLobby();
      }
      return;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return;
    }

    if (topic.includes('/presence/')) {
      if (data.id && data.id !== myClientId) {
        const prev = lobbyPlayers[data.id];
        lobbyPlayers[data.id] = {
          id: data.id,
          nick: sanitizeNick(data.nick),
          team: data.team === 'red' ? 'red' : 'blue',
          inBattle: !!data.inBattle,
          lastSeen: Date.now()
        };

        if (arenaLobbyView.style.display === 'flex') {
          renderLobby();
        }

        if (gameMode === 'arena' && gameState === 'playing') {
          if (data.inBattle) {
            ensureRemoteFighter(lobbyPlayers[data.id]);
            // Если игрок только что зашёл в бой, отправляем ему нашу актуальную позицию
            if (!prev || !prev.inBattle) {
              sendArenaStateNow(true);
            }
          } else {
            removeFighterFromArena(data.id);
          }
        }
      }
    } else if (topic.includes('/state/')) {
      if (data.id && data.id !== myClientId) {
        lobbyPlayers[data.id] = {
          id: data.id,
          nick: sanitizeNick(data.name || (lobbyPlayers[data.id] && lobbyPlayers[data.id].nick) || 'Боец'),
          team: data.team === 'red' ? 'red' : 'blue',
          inBattle: true,
          lastSeen: Date.now()
        };

        if (arenaLobbyView.style.display === 'flex') {
          renderLobby();
        }

        if (gameMode === 'arena' && gameState === 'playing') {
          const rf = ensureRemoteFighter(data);
          if (rf) {
            rf.targetX = data.x;
            rf.targetY = data.y;
            rf.vx = data.vx;
            rf.vy = data.vy;
            rf.facing = data.facing;
            rf.hp = data.hp;
            rf.bonusPct = data.bonusPct;
            rf.comboCount = data.comboCount;
            rf.isShielding = data.isShielding;
            rf.shieldBrokenTimer = data.shieldBrokenTimer;
            rf.isCharging = data.isCharging;
            rf.chargeFrames = data.chargeFrames;
            rf.downDashing = data.downDashing;
            rf.hitstun = data.hitstun;
            rf.attack = data.attack ? { ...data.attack } : null;
          }
        }
      }
    } else if (topic.endsWith('/events')) {
      if (data.type === 'ping' && data.id !== myClientId) {
        publishMyPresence();
        if (gameMode === 'arena' && gameState === 'playing') sendArenaStateNow(true);
      } else if (data.type === 'leave' && data.id && data.id !== myClientId) {
        delete lobbyPlayers[data.id];
        removeFighterFromArena(data.id);
        if (arenaLobbyView.style.display === 'flex') renderLobby();
      } else if (data.type === 'spawn_proj' && data.proj && data.proj.ownerId !== myClientId) {
        if (gameMode === 'arena' && gameState === 'playing') {
          if (!projectiles.some(p => p.id === data.proj.id)) {
            projectiles.push({ ...data.proj });
            SFX.shoot(!!data.proj.isCharged);
          }
        }
      } else if (data.type === 'destroy_proj' && data.projId) {
        const pIdx = projectiles.findIndex(p => p.id === data.projId);
        if (pIdx !== -1) {
          const removed = projectiles.splice(pIdx, 1)[0];
          spawnParticles(removed.x, removed.y, removed.color, removed.isCharged ? 20 : 10);
        }
      } else if (data.type === 'hit_target' && data.targetId === myClientId) {
        if (gameMode === 'arena' && gameState === 'playing' && !processedHitIds.has(data.hitId)) {
          processedHitIds.add(data.hitId);
          if (processedHitIds.size > 200) {
            const firstKey = processedHitIds.values().next().value;
            processedHitIds.delete(firstKey);
          }

          const myF = fighters.find(f => f.id === myClientId);
          if (myF && myF.hp > 0) {
            myF.hp = Math.max(0, myF.hp - (data.damage || 0));
            myF.bonusPct = Math.max(0, myF.bonusPct - PCT_LOSS_ON_HIT);
            myF.comboCount = 0;
            myF.comboTimer = 0;
            myF.attack = null;
            myF.isCharging = false;
            myF.chargeFrames = 0;
            myF.downDashing = false;
            myF.isShielding = false;

            myF.vx = data.kbX || 0;
            myF.vy = data.kbY || -3;
            myF.grounded = false;
            myF.hitstun = data.hitstun || 14;

            const hx = myF.x + myF.w / 2;
            const hy = myF.y + myF.h / 2;
            spawnParticles(hx, hy, data.hitColor || '#fb7185', 16);
            spawnText(hx, myF.y - 12, `-${data.damage}`, '#fb7185', 16);
            triggerShake(8, 8);
            SFX.hit((data.damage || 0) >= 34);
            sendArenaStateNow(true);

            if (myF.hp <= 0) {
              checkArenaVictory();
            }
          }
        }
      } else if (data.type === 'break_shield' && data.targetId === myClientId) {
        if (gameMode === 'arena' && gameState === 'playing' && !processedHitIds.has(data.hitId)) {
          processedHitIds.add(data.hitId);
          const myF = fighters.find(f => f.id === myClientId);
          if (myF) myF.breakShield(false);
        }
      }
    }
  }

  function cleanupNetwork() {
    if (connectTimeout) {
      clearTimeout(connectTimeout);
      connectTimeout = null;
    }
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
    if (stateSyncInterval) {
      clearInterval(stateSyncInterval);
      stateSyncInterval = null;
    }
    if (currentRoomName) {
      publishRoomMsg(`presence/${myClientId}`, '', true, 0);
      publishRoomMsg('events', { type: 'leave', id: myClientId }, false, 0);
    }
    if (localBus) {
      try { localBus.close(); } catch (e) {}
      localBus = null;
    }
    if (mqttClient) {
      try {
        mqttClient.end(true);
      } catch (e) {}
      mqttClient = null;
    }
    lobbyPlayers = {};
    processedHitIds.clear();
    setArenaButtonsDisabled(false);
    arenaLobbyView.style.display = 'none';
    arenaConnectView.style.display = 'flex';
  }

  window.addEventListener('beforeunload', () => {
    if (currentRoomName) {
      publishRoomMsg(`presence/${myClientId}`, '', true, 0);
      publishRoomMsg('events', { type: 'leave', id: myClientId }, false, 0);
    }
  });

  function enterRoomLobby(room, nick) {
    currentRoomName = room;

    const blueCnt = Object.values(lobbyPlayers).filter(p => p.team === 'blue').length;
    const redCnt = Object.values(lobbyPlayers).filter(p => p.team === 'red').length;
    const defaultTeam = blueCnt <= redCnt ? 'blue' : 'red';

    lobbyPlayers[myClientId] = {
      id: myClientId,
      nick,
      team: defaultTeam,
      inBattle: false,
      lastSeen: Date.now()
    };

    document.getElementById('lobby-room-title').textContent = room;
    document.getElementById('lobby-role-badge').textContent = 'ОНЛАЙН';

    arenaConnectView.style.display = 'none';
    arenaLobbyView.style.display = 'flex';
    setArenaStatus('Выбери команду и жми «В БОЙ!» — можно входить в любой момент');
    renderLobby();
    publishMyPresence();
    publishRoomMsg('events', { type: 'ping', id: myClientId }, false, 1);

    // Периодическая синхронизация состояния бойца
    stateSyncInterval = setInterval(() => {
      if (gameMode === 'arena' && gameState === 'playing') {
        sendArenaStateNow(false);
      }
    }, 50);

    heartbeatInterval = setInterval(() => {
      publishMyPresence();

      const now = Date.now();
      let changed = false;

      Object.keys(lobbyPlayers).forEach(pid => {
        if (pid !== myClientId && now - (lobbyPlayers[pid].lastSeen || now) > 25000) {
          delete lobbyPlayers[pid];
          removeFighterFromArena(pid);
          changed = true;
        }
      });

      for (let i = fighters.length - 1; i >= 0; i--) {
        const f = fighters[i];
        if (f.isRemote && now - f.lastSyncAt > 18000) {
          fighters.splice(i, 1);
        }
      }

      if (changed) {
        renderLobby();
      }
    }, 2500);
  }

  function connectToArena(modeAction, brokerIndex = 0) {
    const nick = sanitizeNick(nickInput.value);
    const room = sanitizeRoom(roomInput.value);
    nickInput.value = nick;
    if (!room) {
      setArenaStatus('Введи название комнаты!', true);
      return;
    }

    localStorage.setItem('scf_player_nick', nick);
    cleanupNetwork();
    currentRoomName = room;
    setArenaButtonsDisabled(true);
    setArenaStatus('Подключение к серверу комнат...');

    // Инициализируем локальный канал браузера (работает для 2 вкладок/окон на одном ПК даже без интернета)
    if (typeof BroadcastChannel !== 'undefined') {
      localBus = new BroadcastChannel(`scf_room_${room}`);
      localBus.onmessage = (ev) => {
        if (ev.data && ev.data.topic) {
          handleIncomingNetworkMessage(ev.data.topic, ev.data.raw);
        }
      };
    }

    if (typeof mqtt === 'undefined') {
      setArenaStatus('Библиотека сети не загрузилась. Проверь интернет и обнови страницу.', true);
      setArenaButtonsDisabled(false);
      return;
    }

    const brokerUrl = MQTT_BROKERS[brokerIndex] || MQTT_BROKERS[0];
    mqttClient = mqtt.connect(brokerUrl, {
      clientId: 'scf_' + myClientId + '_' + Math.floor(Math.random() * 10000),
      clean: true,
      connectTimeout: 5500,
      reconnectPeriod: 0,
      will: {
        topic: `${TOPIC_PREFIX}${room}/presence/${myClientId}`,
        payload: '',
        qos: 0,
        retain: true
      }
    });

    let resolved = false;
    const handleFailure = () => {
      if (resolved) return;
      resolved = true;
      if (brokerIndex + 1 < MQTT_BROKERS.length) {
        connectToArena(modeAction, brokerIndex + 1);
        return;
      }
      cleanupNetwork();
      setArenaStatus('Не удалось подключиться к облаку. Проверь интернет и попробуй снова.', true);
    };

    connectTimeout = setTimeout(handleFailure, 6000);

    mqttClient.on('connect', () => {
      mqttClient.subscribe(`${TOPIC_PREFIX}${room}/#`, { qos: 1 }, (err) => {
        if (err) {
          handleFailure();
          return;
        }

        setArenaStatus(modeAction === 'create' ? 'Проверка названия комнаты...' : 'Поиск комнаты «' + room + '»...');
        publishRoomMsg('events', { type: 'ping', id: myClientId }, false, 1);

        // Ждём 1.1 сек, чтобы получить retained-список игроков и ответы от тех, кто внутри
        setTimeout(() => {
          if (resolved) return;
          resolved = true;
          clearTimeout(connectTimeout);
          connectTimeout = null;
          setArenaButtonsDisabled(false);

          const roomExists = Object.keys(lobbyPlayers).length > 0;

          if (modeAction === 'create') {
            if (roomExists) {
              cleanupNetwork();
              setArenaStatus('Комната «' + room + '» уже существует! Нажми «Войти в комнату».', true);
            } else {
              enterRoomLobby(room, nick);
            }
          } else {
            if (roomExists) {
              enterRoomLobby(room, nick);
            } else {
              cleanupNetwork();
              setArenaStatus('Комната «' + room + '» не найдена! Проверь название или нажми «Создать комнату».', true);
            }
          }
        }, 1150);
      });
    });

    mqttClient.on('message', (topic, message) => {
      handleIncomingNetworkMessage(topic, message.toString());
    });

    mqttClient.on('error', handleFailure);
  }

  document.getElementById('create-room-btn').addEventListener('click', () => connectToArena('create'));
  document.getElementById('join-room-btn').addEventListener('click', () => connectToArena('join'));

  document.getElementById('pick-blue-btn').addEventListener('click', () => {
    if (lobbyPlayers[myClientId]) {
      lobbyPlayers[myClientId].team = 'blue';
      renderLobby();
      publishMyPresence();
    }
  });

  document.getElementById('pick-red-btn').addEventListener('click', () => {
    if (lobbyPlayers[myClientId]) {
      lobbyPlayers[myClientId].team = 'red';
      renderLobby();
      publishMyPresence();
    }
  });

  document.getElementById('lobby-leave-btn').addEventListener('click', () => {
    cleanupNetwork();
    setArenaStatus('');
  });

  // Свободный вход в бой в любой момент для каждого игрока
  document.getElementById('lobby-start-btn').addEventListener('click', () => {
    const me = lobbyPlayers[myClientId];
    if (!me) return;

    me.inBattle = true;
    arenaMatchStartTime = Date.now();
    arenaHadBothTeams = false;
    renderLobby();

    const isBlue = me.team === 'blue';
    const spawnX = isBlue ? 250 : 670;

    const myFighter = new Fighter({
      id: myClientId,
      name: sanitizeNick(me.nick),
      team: me.team,
      x: spawnX,
      y: 220,
      facing: isBlue ? 1 : -1,
      isBot: false,
      isRemote: false
    });

    fighters = [myFighter];

    // Подгружаем всех, кто уже в бою в этой комнате
    Object.values(lobbyPlayers).forEach(p => {
      if (p.id !== myClientId && p.inBattle) {
        ensureRemoteFighter(p);
      }
    });

    startMatchUI('arena');
    publishMyPresence();
    sendArenaStateNow(true);
    publishRoomMsg('events', { type: 'ping', id: myClientId }, false, 1);
  });

  function checkArenaVictory() {
    if (gameMode !== 'arena' || gameState !== 'playing') return;
    if (Date.now() - arenaMatchStartTime < 2000) return;

    const blueAll = fighters.filter(f => f.team === 'blue');
    const redAll = fighters.filter(f => f.team === 'red');

    if (blueAll.length > 0 && redAll.length > 0) {
      arenaHadBothTeams = true;
    }

    if (!arenaHadBothTeams || blueAll.length === 0 || redAll.length === 0) return;

    const blueAlive = blueAll.some(f => f.hp > 0);
    const redAlive = redAll.some(f => f.hp > 0);
    if (!blueAlive || !redAlive) {
      if (lobbyPlayers[myClientId]) {
        lobbyPlayers[myClientId].inBattle = false;
        publishMyPresence();
      }
      const winText = blueAlive ? 'ПОБЕДА СИНИХ!' : 'ПОБЕДА КРАСНЫХ!';
      endGame(winText);
    }
  }

  // --- Управление матчами ---
  function startMatchUI(mode) {
    gameMode = mode;
    projectiles = [];
    particles = [];
    floatingTexts = [];
    slashEffects = [];
    resetAllInputs();
    gameState = 'playing';

    hud.classList.remove('hidden');
    startMenu.classList.remove('visible');
    overlay.classList.remove('visible');
    if (document.activeElement) document.activeElement.blur();

    if (mode === 'arena') {
      p1HpBarBg.classList.remove('hidden');
      botHpBarBg.classList.remove('hidden');
      centerHud.classList.add('visible');
      centerMainStat.textContent = 'АРЕНА';
      centerSubStat.textContent = currentRoomName.toUpperCase();
    } else if (mode === 'practice') {
      p1HpBarBg.classList.add('hidden');
      botHpBarBg.classList.add('hidden');
      p1HpText.textContent = 'БЕССМЕРТИЕ';
      botHpText.textContent = 'БЕССМЕРТИЕ';
      centerHud.classList.add('visible');
    } else if (mode === 'survival') {
      p1HpBarBg.classList.remove('hidden');
      botHpBarBg.classList.remove('hidden');
      centerHud.classList.add('visible');
    } else {
      p1HpBarBg.classList.remove('hidden');
      botHpBarBg.classList.remove('hidden');
      centerHud.classList.remove('visible');
    }
  }

  function startSoloMatch(mode) {
    survivalKills = 0;
    practiceTotalDamage = 0;

    const p1 = new Fighter({ id: myClientId, name: 'Игрок', team: 'blue', x: 280, y: 280, facing: 1, isBot: false });
    const bot = new Fighter({ id: 'bot', name: 'Бот', team: 'red', x: 640, y: 280, facing: -1, isBot: true });
    fighters = [p1, bot];

    p1NameLabel.textContent = 'Игрок';
    if (mode === 'practice') {
      botNameLabel.textContent = 'Манекен (Лёгкий)';
    } else if (mode === 'survival') {
      botNameLabel.textContent = 'Бот #1 (Лёгкий)';
    } else {
      botNameLabel.textContent = DIFFICULTIES[currentDifficulty].label;
    }

    startMatchUI(mode);
  }

  function handleSurvivalBotKilled(bot) {
    survivalKills++;
    if (survivalKills > survivalBest) {
      survivalBest = survivalKills;
      localStorage.setItem('scf_survival_best', String(survivalBest));
      menuSurvivalBest.textContent = survivalBest;
    }

    const oldX = bot.x + bot.w / 2;
    const oldY = bot.y + bot.h / 2;
    spawnParticles(oldX, oldY, '#fb7185', 28);
    spawnParticles(oldX, oldY, '#facc15', 18);

    const me = fighters[0];
    const spawnLeft = me && me.x > W / 2;
    bot.reset(spawnLeft ? 1 : -1);
    bot.x = spawnLeft ? 230 : 690;
    bot.y = 90;

    botNameLabel.textContent = `Бот #${survivalKills + 1} (Лёгкий)`;
    spawnText(bot.x + bot.w / 2, 140, `БОТ #${survivalKills + 1} ВЫШЕЛ НА АРЕНУ!`, '#facc15', 18);
    triggerShake(9, 10);
  }

  function endGame(text) {
    gameState = 'gameover';
    resetAllInputs();
    if (gameMode === 'survival') {
      winnerText.textContent = 'ВЫЖИВАНИЕ ОКОНЧЕНО';
      winnerText.style.color = '#facc15';
      gameoverStats.style.display = 'block';
      gameoverStats.innerHTML = `Убито ботов за забег: <span style="color:#38bdf8;font-size:20px;">${survivalKills}</span><br>Личный рекорд: <span style="color:#facc15;">${survivalBest}</span>`;
    } else {
      winnerText.textContent = text;
      winnerText.style.color = text.includes('КРАСНЫХ') || text.includes('БОТ') ? '#fb7185' : '#38bdf8';
      gameoverStats.style.display = 'none';
    }
    overlay.classList.add('visible');
  }

  function returnToMenu() {
    projectiles = [];
    particles = [];
    floatingTexts = [];
    slashEffects = [];
    resetAllInputs();

    if (gameMode === 'arena' && lobbyPlayers[myClientId]) {
      lobbyPlayers[myClientId].inBattle = false;
      renderLobby();
      publishMyPresence();
    }

    fighters = [];
    gameState = 'menu';
    hud.classList.add('hidden');
    overlay.classList.remove('visible');
    startMenu.classList.add('visible');
    menuSurvivalBest.textContent = survivalBest;
  }

  startBtn.addEventListener('click', () => startSoloMatch('duel'));
  document.getElementById('start-survival-btn').addEventListener('click', () => startSoloMatch('survival'));
  document.getElementById('start-practice-btn').addEventListener('click', () => startSoloMatch('practice'));

  restartBtn.addEventListener('click', () => {
    if (gameMode === 'arena') {
      document.getElementById('lobby-start-btn').click();
    } else {
      startSoloMatch(gameMode);
    }
  });

  menuBtn.addEventListener('click', returnToMenu);
  hudMenuBtn.addEventListener('click', returnToMenu);

  function updateHUD() {
    const me = fighters.find(f => f.id === myClientId) || fighters[0];
    if (!me) return;

    if (gameMode === 'arena') {
      // Левая полоска: строго личное HP и статы самого игрока (союзники в HUD не выводятся)
      p1NameLabel.textContent = `${me.name} (Вы)`;
      p1HpText.textContent = `${me.hp} / ${MAX_HP} HP`;
      p1HpBar.style.width = `${(me.hp / MAX_HP) * 100}%`;

      // Правая полоска: одна общая полоса HP на всех противников
      const enemies = fighters.filter(f => f.team !== me.team);
      const enemiesHp = enemies.reduce((s, f) => s + f.hp, 0);
      const enemiesMax = Math.max(MAX_HP, enemies.length * MAX_HP);

      botNameLabel.textContent = enemies.length > 1 ? `Враги (${enemies.length})` : (enemies[0] ? enemies[0].name : 'Ожидание врага...');
      botHpText.textContent = enemies.length > 0 ? `${enemiesHp} / ${enemiesMax} HP` : `0 / ${MAX_HP} HP`;
      botHpBar.style.width = enemies.length > 0 ? `${(enemiesHp / enemiesMax) * 100}%` : '0%';

      const activeEnemy = enemies.find(f => f.hp > 0) || enemies[0];
      if (activeEnemy) {
        botMult.textContent = `+${activeEnemy.bonusPct}%`;
        botMult.style.color = activeEnemy.bonusPct >= 50 ? '#facc15' : '#fb7185';
        botCombo.textContent = activeEnemy.comboCount > 0 ? `КОМБО: ${activeEnemy.comboCount} 🔥` : 'КОМБО: 0';
        botCombo.classList.toggle('active', activeEnemy.comboCount > 0);
        if (activeEnemy.shieldBrokenTimer > 0) {
          botShield.textContent = `ЩИТ СЛОМАН: ${(activeEnemy.shieldBrokenTimer / 60).toFixed(1)}с`;
          botShield.classList.add('broken');
        } else {
          botShield.textContent = activeEnemy.isShielding ? 'ЩИТ: АКТИВЕН' : 'ЩИТ: ГОТОВ';
          botShield.classList.remove('broken');
        }
      } else {
        botMult.textContent = '+0%';
        botMult.style.color = '#fb7185';
        botCombo.textContent = 'КОМБО: 0';
        botCombo.classList.remove('active');
        botShield.textContent = 'ЩИТ: —';
        botShield.classList.remove('broken');
      }
    } else if (gameMode === 'practice') {
      const opp = fighters[1] || me;
      p1HpText.textContent = 'БЕССМЕРТИЕ';
      botHpText.textContent = 'БЕССМЕРТИЕ';
      centerMainStat.textContent = `УРОН: ${practiceTotalDamage}`;
      centerSubStat.textContent = 'РЕЖИМ ПРАКТИКИ';

      botMult.textContent = `+${opp.bonusPct}%`;
      botMult.style.color = opp.bonusPct >= 50 ? '#facc15' : '#fb7185';
      botCombo.textContent = opp.comboCount > 0 ? `КОМБО: ${opp.comboCount} 🔥` : 'КОМБО: 0';
      botCombo.classList.toggle('active', opp.comboCount > 0);
      if (opp.shieldBrokenTimer > 0) {
        botShield.textContent = `ЩИТ СЛОМАН: ${(opp.shieldBrokenTimer / 60).toFixed(1)}с`;
        botShield.classList.add('broken');
      } else {
        botShield.textContent = opp.isShielding ? 'ЩИТ: АКТИВЕН' : 'ЩИТ: ГОТОВ';
        botShield.classList.remove('broken');
      }
    } else {
      const opp = fighters[1] || me;
      p1HpText.textContent = `${me.hp} / ${MAX_HP} HP`;
      p1HpBar.style.width = `${(me.hp / MAX_HP) * 100}%`;
      botHpText.textContent = `${opp.hp} / ${MAX_HP} HP`;
      botHpBar.style.width = `${(opp.hp / MAX_HP) * 100}%`;

      if (gameMode === 'survival') {
        centerMainStat.textContent = `УБИТО: ${survivalKills}`;
        centerSubStat.textContent = `РЕКОРД: ${survivalBest}`;
      }

      botMult.textContent = `+${opp.bonusPct}%`;
      botMult.style.color = opp.bonusPct >= 50 ? '#facc15' : '#fb7185';
      botCombo.textContent = opp.comboCount > 0 ? `КОМБО: ${opp.comboCount} 🔥` : 'КОМБО: 0';
      botCombo.classList.toggle('active', opp.comboCount > 0);

      if (opp.shieldBrokenTimer > 0) {
        botShield.textContent = `ЩИТ СЛОМАН: ${(opp.shieldBrokenTimer / 60).toFixed(1)}с`;
        botShield.classList.add('broken');
      } else {
        botShield.textContent = opp.isShielding ? 'ЩИТ: АКТИВЕН' : 'ЩИТ: ГОТОВ';
        botShield.classList.remove('broken');
      }
    }

    p1Mult.textContent = `+${me.bonusPct}%`;
    p1Mult.style.color = me.bonusPct >= 50 ? '#facc15' : '#38bdf8';
    p1Combo.textContent = me.comboCount > 0 ? `КОМБО: ${me.comboCount} 🔥` : 'КОМБО: 0';
    p1Combo.classList.toggle('active', me.comboCount > 0);

    if (me.shieldBrokenTimer > 0) {
      p1Shield.textContent = `ЩИТ СЛОМАН: ${(me.shieldBrokenTimer / 60).toFixed(1)}с`;
      p1Shield.classList.add('broken');
    } else {
      p1Shield.textContent = me.isShielding ? 'ЩИТ: АКТИВЕН' : 'ЩИТ: ГОТОВ';
      p1Shield.classList.remove('broken');
    }
  }

  function updateProjectiles() {
    for (let i = projectiles.length - 1; i >= 0; i--) {
      const p = projectiles[i];
      p.x += p.vx;
      p.life--;

      if (Math.random() < 0.65) {
        particles.push({
          x: p.x,
          y: p.y + (Math.random() - 0.5) * p.radius,
          vx: -p.vx * 0.15,
          vy: (Math.random() - 0.5) * 1.5,
          life: 14,
          maxLife: 14,
          color: p.color,
          size: p.isCharged ? 5 : 3
        });
      }

      let hitDone = false;
      for (const target of fighters) {
        if (target.team === p.team || target.hp <= 0) continue;

        if (target.isShielding) {
          const tcx = target.x + target.w / 2;
          const tcy = target.y + target.h / 2;
          const distToShield = Math.hypot(p.x - tcx, p.y - tcy);

          if (distToShield <= p.radius + 42) {
            if (p.isCharged) {
              if (p.ownerId === myClientId && target.isRemote) {
                publishRoomMsg('events', { type: 'break_shield', hitId: `${myClientId}_${Date.now()}_${Math.random()}`, targetId: target.id }, false, 1);
              }
              target.breakShield(target.isRemote);
              spawnParticles(p.x, p.y, '#facc15', 24);
            } else {
              spawnParticles(p.x, p.y, '#7dd3fc', 12);
              spawnText(p.x, p.y - 12, 'БЛОК!', '#7dd3fc', 14);
              SFX.block();
            }
            if (gameMode === 'arena' && p.ownerId === myClientId) {
              publishRoomMsg('events', { type: 'destroy_proj', projId: p.id }, false, 1);
            }
            hitDone = true;
            break;
          }
        } else if (circleRectOverlap(p, target)) {
          if (gameMode !== 'arena' || p.ownerId === myClientId) {
            const owner = fighters.find(f => f.id === p.ownerId) || fighters[0];
            owner.applyHitToTarget(target, {
              baseDmg: p.baseDmg,
              baseKb: p.baseKb,
              liftY: p.isCharged ? -4.8 : -2.2,
              dir: Math.sign(p.vx),
              hitColor: p.color,
              label: p.isCharged ? 'МЕГА-ШАР!' : null
            });
            if (gameMode === 'arena') {
              publishRoomMsg('events', { type: 'destroy_proj', projId: p.id }, false, 1);
            }
          }
          spawnParticles(p.x, p.y, p.color, p.isCharged ? 24 : 10);
          hitDone = true;
          break;
        }
      }

      if (hitDone || p.life <= 0 || p.x < -60 || p.x > W + 60) {
        projectiles.splice(i, 1);
      }
    }
  }

  function drawProjectiles() {
    for (const p of projectiles) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
      ctx.fillStyle = p.color;
      ctx.shadowColor = p.color;
      ctx.shadowBlur = p.isCharged ? 22 : 10;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius * 0.45, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
    }
  }

  function loop() {
    animTick++;

    if (gameState === 'playing') {
      fighters.forEach(f => f.update(fighters));
      updateProjectiles();

      if (gameMode === 'arena' && animTick % 20 === 0) {
        checkArenaVictory();
      }
    }

    ctx.clearRect(0, 0, W, H);
    ctx.save();

    if (shakeTime > 0) {
      shakeTime--;
      const dx = (Math.random() - 0.5) * shakeIntensity;
      const dy = (Math.random() - 0.5) * shakeIntensity;
      ctx.translate(dx, dy);
    }

    drawCyberpunkBackground();
    drawCyberpunkPlatforms();

    if (gameState !== 'menu') {
      fighters.forEach(f => f.draw());
      drawProjectiles();

      for (let i = slashEffects.length - 1; i >= 0; i--) {
        const se = slashEffects[i];
        se.life--;
        if (se.life <= 0) {
          slashEffects.splice(i, 1);
          continue;
        }
        drawCrescentSlash(
          ctx,
          se.x,
          se.y,
          se.rx,
          se.ry,
          se.startAngle,
          se.endAngle,
          se.thickness,
          se.color,
          se.glowColor,
          se.life / se.maxLife
        );
      }
    }

    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.x += pt.vx;
      pt.y += pt.vy;
      pt.life--;
      if (pt.life <= 0) {
        particles.splice(i, 1);
        continue;
      }
      ctx.globalAlpha = pt.life / pt.maxLife;
      ctx.fillStyle = pt.color;
      ctx.fillRect(pt.x, pt.y, pt.size, pt.size);
    }
    ctx.globalAlpha = 1;

    for (let i = floatingTexts.length - 1; i >= 0; i--) {
      const ft = floatingTexts[i];
      ft.y += ft.vy;
      ft.life--;
      if (ft.life <= 0) {
        floatingTexts.splice(i, 1);
        continue;
      }
      ctx.globalAlpha = Math.min(1, ft.life / 15);
      ctx.font = `900 ${ft.size}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillStyle = '#0d0f17';
      ctx.fillText(ft.text, ft.x + 2, ft.y + 2);
      ctx.fillStyle = ft.color;
      ctx.fillText(ft.text, ft.x, ft.y);
    }
    ctx.globalAlpha = 1;

    ctx.restore();
    updateHUD();
    requestAnimationFrame(loop);
  }

  requestAnimationFrame(loop);
})();
