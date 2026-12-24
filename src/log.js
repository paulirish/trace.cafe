
export const MAX_LOG_LINES = 500;

export function hijackConsole(){
  const textarea = $('textarea');
  const consoleEl = $('.console');
  const details = textarea.closest('details');
  const detailsSummaryItem = $('details summary span');
  /** @type {string[]} */
  const logLines = [];
  let latestLogText = '';
  let updateScheduled = false;

  const render = () => {
    updateScheduled = false;
    detailsSummaryItem.textContent = latestLogText;
    if (details && !details.open) return;
    textarea.textContent = logLines.join('\n');
    textarea.scrollTop = textarea.scrollHeight;
  };

  const scheduleRender = () => {
    if (updateScheduled) return;
    updateScheduled = true;
    requestAnimationFrame(render);
  };

  details?.addEventListener('toggle', () => {
    if (details.open) scheduleRender();
  });

  const origConsole = globalThis.console;
  for (const method of 'log warn error'.split(' ')) {
    const handler = {
      apply: function(target, thisArg, argumentsList) {
        const logText = argumentsList.map(arg => {
          return typeof arg === 'string' ? arg : JSON.stringify(arg)?.slice(0, 1000)
        }).join('\t');
        const logLine = `[${method.padStart(5)}] ${logText}`;
        consoleEl.classList.add('populated');
        logLines.push(logLine);
        if (logLines.length > MAX_LOG_LINES) logLines.shift();
        latestLogText = logText;
        scheduleRender();
        return target(...argumentsList);
      }
    };
    const proxyConsoleFn = new Proxy(origConsole[method], handler);
    window.console[method] = proxyConsoleFn;
  }
}
