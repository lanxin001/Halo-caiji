const store = require('./store');
const { safeError } = require('./utils');

let timer = null;
let publishing = false;
let searching = false;

function start(publishFn, searchFn) {
  if (timer) return;
  timer = setInterval(async () => {
    const state = store.load();
    const now = Date.now();

    if (!publishing) {
      const dueJobs = state.jobs.filter((job) => {
        if (!['scheduled', 'failed'].includes(job.status)) return false;
        if (job.retryAt && new Date(job.retryAt).getTime() > now) return false;
        return new Date(job.dueAt).getTime() <= now;
      });
      if (dueJobs.length) {
        publishing = true;
        try {
          for (const job of dueJobs.slice(0, 3)) {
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
              store.addLog('info', '定时任务发布成功', draft.title, draft.ownerId);
            } catch (err) {
              store.update((s) => {
                const target = s.jobs.find((item) => item.id === job.id);
                if (target) {
                  target.status = 'failed';
                  target.error = safeError(err);
                  target.finishedAt = new Date().toISOString();
                }
              });
              store.addLog('error', '定时任务发布失败', `${draft.title}：${safeError(err)}`, draft.ownerId);
            }
          }
        } finally {
          publishing = false;
        }
      }
    }

    if (!searching && searchFn) {
      const fresh = store.load();
      const dueTasks = fresh.searchTasks.filter((task) => {
        if (!task.enabled || !task.nextRunAt) return false;
        return new Date(task.nextRunAt).getTime() <= now;
      });
      if (dueTasks.length) {
        searching = true;
        try {
          for (const task of dueTasks.slice(0, 2)) {
            await searchFn(task.id);
          }
        } catch (err) {
          store.addLog('error', '定时检索异常', safeError(err));
        } finally {
          searching = false;
        }
      }
    }
  }, 5000);
  timer.unref?.();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop };
