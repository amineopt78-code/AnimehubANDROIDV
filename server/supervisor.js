// مدير دورة حياة Anivexa. لا يعدل Anivexa، ولا يقتل إلا العملية التي شغلها هو.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const SECRET = /KEY|TOKEN|SECRET|PASSWORD/i;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return !isZombie(pid); } catch { return false; } };
const procFile = (pid, name) => { try { return readFileSync(`/proc/${pid}/${name}`, 'utf8'); } catch { return ''; } };
const isZombie = pid => /\)\s+Z\s/.test(procFile(pid, 'stat'));

export function memoryMb(pid) {
  const found = procFile(pid, 'status').match(/VmRSS:\s+(\d+)/);
  return found ? Math.round(found[1] / 1024) : null;
}
const cpuSeconds = pid => {
  const stat = procFile(pid, 'stat');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return stat ? (Number(fields[11]) + Number(fields[12])) / 100 : null;
};

export function createSupervisor({
  dir = '', command = 'node server.js', port = 4000, pidFile = '', deepPath = '/episodes/anizone/21?map=false',
  intervalMs = 15000, timeoutMs = 8000, deepTimeoutMs = 60000, deepEvery = 8, failLimit = 3, deepLimit = 3,
  maxRssMb = 700, maxRestarts = 3, windowMs = 10 * 60000, backoffMs = 5000, graceMs = 8000, bootMs = 30000,
  preventiveMs = 0, canRestartNow = () => true, log = () => {}
} = {}) {
  const configured = Boolean(dir && existsSync(dir));
  let child = null;
  let pid = 0;
  let desired = false;      // هل يجب أن يبقى Anivexa يعمل؟
  let busy = Promise.resolve();
  let timer = null;
  let checks = 0;
  let failures = 0;
  let deepFailures = 0;
  let heavy = 0;
  let startedAt = 0;
  let cpu = null;
  let restarts = [];
  const status = {
    configured, state: configured ? 'stopped' : 'unconfigured', port, restartCount: 0, lastRestartAt: '', lastRestartReason: '',
    lastCheckAt: '', latencyMs: null, averageLatencyMs: null, memoryMb: null, cpuPercent: null, message: ''
  };

  const set = (state, message = '') => { status.state = state; status.message = message; };

  async function probe(path = '/', limit = timeoutMs) {
    const started = Date.now();
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(limit) });
      await response.arrayBuffer();
      return { responded: true, status: response.status, ms: Date.now() - started };
    } catch (error) {
      return { responded: false, ms: Date.now() - started, error: error.name === 'TimeoutError' ? 'timeout' : 'refused' };
    }
  }

  // نتحقق أن PID المحفوظ هو فعلاً Anivexa الذي شغلناه، لا عملية أخرى أخذت الرقم.
  function ownsPid(candidate) {
    if (!candidate || !alive(candidate)) return false;
    try {
      return realpathSync(`/proc/${candidate}/cwd`) === realpathSync(dir)
        && procFile(candidate, 'cmdline').split('\0').join(' ').includes(command.split(' ').at(-1));
    } catch { return false; }
  }
  const forget = () => { child = null; pid = 0; if (pidFile) try { unlinkSync(pidFile); } catch {} };

  function adopt() {
    if (!pidFile || !existsSync(pidFile)) return false;
    const saved = Number(readFileSync(pidFile, 'utf8'));
    if (!ownsPid(saved)) { try { unlinkSync(pidFile); } catch {} return false; }
    pid = saved;
    desired = true;
    startedAt = Date.now();
    set('running', 'عملية سابقة استعيدت');
    return true;
  }

  async function launch() {
    if (!configured) throw new Error('اضبط ANIVEXA_DIR على مجلد Anivexa أولاً');
    if (pid && alive(pid)) return;
    forget();
    if ((await probe('/', 2000)).responded) {
      set('external', `المنفذ ${port} تستعمله عملية لم يشغلها الخادم. أوقفها يدوياً ثم اضغط تشغيل`);
      return;
    }
    set('starting');
    const [program, ...args] = command.split(' ').filter(Boolean);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRET.test(name)));
    const started = spawn(program === 'node' ? process.execPath : program, args, {
      cwd: dir, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe']
    });
    let tail = '';
    started.stderr.on('data', chunk => { tail = (tail + chunk).slice(-600); });
    started.on('error', error => { tail = error.message; });
    started.on('exit', code => {
      if (child !== started || started.expected) return;
      log('anivexa', `توقف Anivexa (رمز ${code}) ${tail.trim().split('\n').at(-1) || ''}`);
      forget();
      if (desired && status.state === 'running') recover('توقفت العملية');
    });
    child = started;
    pid = started.pid || 0;
    if (pidFile && pid) writeFileSync(pidFile, String(pid));
    const deadline = Date.now() + bootMs;
    while (Date.now() < deadline) {
      if (!pid || !alive(pid)) break;
      if ((await probe('/', 1500)).responded) {
        startedAt = Date.now();
        failures = deepFailures = heavy = 0;
        set('running');
        return;
      }
      await sleep(200);
    }
    await terminate();
    set('error', 'فشل الإقلاع. ' + (tail.trim().split('\n').at(-1) || 'لم يستجب في المهلة'));
    throw new Error(status.message);
  }

  async function terminate() {
    const target = pid;
    if (!target) return forget();
    const mine = () => child ? child.pid === target && child.exitCode === null && child.signalCode === null : ownsPid(target);
    if (child) child.expected = true;
    if (mine()) {
      try { process.kill(target, 'SIGTERM'); } catch {}
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && mine() && alive(target)) await sleep(100);
      if (mine() && alive(target)) {
        log('anivexa', 'لم يستجب لإشارة الإيقاف، إنهاء بالقوة');
        try { process.kill(target, 'SIGKILL'); } catch {}
        await sleep(200);
      }
    }
    forget();
  }

  // العمليات (تشغيل/إيقاف/إعادة) تنفذ واحدة بعد الأخرى.
  const serial = task => { const next = busy.then(task, task); busy = next.catch(() => {}); return next; };

  async function doRestart(reason) {
    if (status.state === 'external') throw new Error(status.message);
    set('restarting', reason);
    const deadline = Date.now() + graceMs;
    while (!canRestartNow() && Date.now() < deadline) await sleep(200);
    await terminate();
    status.restartCount += 1;
    status.lastRestartAt = new Date().toISOString();
    status.lastRestartReason = reason;
    log('anivexa', 'إعادة تشغيل: ' + reason);
    await launch();
  }

  function recover(reason) {
    return serial(async () => {
      if (!desired || status.state === 'failed') return;
      restarts = restarts.filter(at => Date.now() - at < windowMs);
      if (restarts.length >= maxRestarts) {
        await terminate();
        set('failed', `توقفت المحاولات التلقائية بعد ${maxRestarts} إعادات (${reason}). شغّله يدوياً`);
        log('anivexa', status.message);
        return;
      }
      set('restarting', reason);
      await sleep(backoffMs * 3 ** restarts.length);
      if (!desired) return;
      restarts.push(Date.now());
      try { await doRestart(reason); }
      catch (error) { log('anivexa', error.message); setImmediate(() => recover(reason)); }
    });
  }

  async function check({ deep = false } = {}) {
    if (!configured) return { ...status };
    const result = await probe('/');
    status.lastCheckAt = new Date().toISOString();
    status.latencyMs = result.responded ? result.ms : null;
    if (result.responded) status.averageLatencyMs = Math.round(status.averageLatencyMs === null ? result.ms : status.averageLatencyMs * 0.8 + result.ms * 0.2);
    status.memoryMb = pid ? memoryMb(pid) : null;
    const used = pid ? cpuSeconds(pid) : null;
    status.cpuPercent = used !== null && cpu?.pid === pid ? Math.max(0, Math.round((used - cpu.used) / ((Date.now() - cpu.at) / 1000) * 100)) : null;
    cpu = used === null ? null : { pid, used, at: Date.now() };
    let deepResult = null;
    if (deep && result.responded) {
      // أي رد (حتى 404/500 من مزود خارجي) يعني أن Anivexa يعالج الطلبات.
      deepResult = await probe(deepPath, deepTimeoutMs);
      deepFailures = deepResult.responded ? 0 : deepFailures + 1;
    }
    if (status.state !== 'running') {
      if (status.state === 'stopped' && result.responded) set('external', 'يعمل خارج إدارة الخادم');
      else if (status.state === 'external' && !result.responded) set('stopped');
      return { ...status, deep: deepResult };
    }
    failures = result.responded ? 0 : failures + 1;
    heavy = status.memoryMb > maxRssMb ? heavy + 1 : 0;
    if (failures >= failLimit) recover(`لا يستجيب (${failures} فحوص متتالية)`);
    else if (deepFailures >= deepLimit) recover('طلبات الحلقات معلقة دون رد');
    else if (heavy >= failLimit) recover(`استهلاك ذاكرة مرتفع (${status.memoryMb} MB)`);
    else if (preventiveMs && Date.now() - startedAt > preventiveMs && canRestartNow()) serial(() => doRestart('إعادة تشغيل وقائية')).catch(() => {});
    else return { ...status, deep: deepResult };
    failures = deepFailures = heavy = 0;
    return { ...status, deep: deepResult };
  }

  function watch() {
    if (!configured) return;
    timer = setTimeout(async () => {
      checks += 1;
      try { await check({ deep: deepEvery > 0 && checks % deepEvery === 0 }); } catch (error) { log('anivexa', error.message); }
      if (timer) watch();
    }, intervalMs);
    timer.unref?.();
  }

  return {
    status: () => ({ ...status, pid: pid || null }),
    check: () => check({ deep: true }),
    start() {
      return serial(async () => { restarts = []; desired = true; if (status.state === 'failed') set('stopped'); await launch(); return this.status(); });
    },
    stop() {
      desired = false;
      return serial(async () => {
        if (status.state === 'external') throw new Error(status.message);
        await terminate();
        if (configured) set('stopped');
        return this.status();
      });
    },
    restart(reason = 'طلب يدوي') {
      return serial(async () => { restarts = []; desired = true; await doRestart(reason); return this.status(); });
    },
    async boot(autostart) {
      if (!configured) return;
      if (!adopt()) {
        if (autostart) await this.start().catch(error => log('anivexa', error.message));
        else await check();
      }
      watch();
    },
    async shutdown({ keep = false } = {}) {
      clearTimeout(timer);
      timer = null;
      desired = false;
      if (!keep) await serial(terminate);
    }
  };
}
