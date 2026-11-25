const store = require('./store');
const { safeError } = require('./utils');

let timer = null;
let running = false;

function start(publishFn) {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    const state = store.load();
    const now = Date.now();
    const due = state.jobs.filter((job) => {
      if (!['scheduled', 'failed'].includes(job.status)) return false;
      if (job.retryAt && new Date(job.retryAt).getTime() > now) return false;
      return new Date(job.dueAt).getTime() <= now;
    });
    if (!due.length) return;
    running = true;
    try {
      for (const job of due.slice(0, 3)) {
        const draft = state.drafts.find((item) => item.id === job.draftId);
        if (!draft) {
          store.update((s) => {
            const target = s.jobs.find((item) => item.id === job.id);
            if (target) {
              target.status = 'failed';
              target.error = '草稿不存在';
              target.updatedAt = new Date().toISOString();
            }
          });
          continue;
        }
        store.update((s) => {
          const target = s.jobs.find((item) => item.id === job.id);
          if (target) {
            target.status = 'running';
            target.updatedAt = new Date().toISOString();
          }
        });
        try {
          const result = await publishFn(draft.id);
          store.update((s) => {
            const target = s.jobs.find((item) => item.id === job.id);
            if (target) {
              target.status = 'done';
              target.error = '';
              target.result = result;
              target.finishedAt = new Date().toISOString();
            }
            const item = s.drafts.find((d) => d.id === job.draftId);
            if (item) item.status = 'published';
          });
          store.addLog('info', '定时任务发布成功', draft.title);
        } catch (err) {
          store.update((s) => {
            const target = s.jobs.find((item) => item.id === job.id);
            if (target) {
              target.status = 'failed';
              target.error = safeError(err);
              target.finishedAt = new Date().toISOString();
            }
          });
          store.addLog('error', '定时任务发布失败', `${draft.title}：${safeError(err)}`);
        }
      }
    } finally {
      running = false;
    }
  }, 5000);
  timer.unref?.();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop };
