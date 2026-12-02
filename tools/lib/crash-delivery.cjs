// What tools/check-crash-reporting.cjs can say when the receiver has not acknowledged every report. A failed live run
// leaves only its log: the receipt is written after the last acknowledgement, and the receiver is not read from here.

/**
 * Keeps, from this call on, the receiver's answer to each report the viewer posts: the HTTP status, or the error's code
 * or name when no status came. Evaluated in the viewer's main process, so it must not use anything from this file.
 * @param _electron Playwright passes Electron's module first
 * @param {string} path the path the viewer posts its reports to
 * @returns {(number|string)[]} the answers in the order they came; the list grows as the viewer posts
 */
function keepAnswers(_electron, path) {
  const answers = [], answered = new WeakSet();
  const posted = request => request.method === 'POST' && request.path === path;
  // The viewer posts with Node's fetch, which publishes each response and each failed request on these channels.
  const channel = process.getBuiltinModule('node:diagnostics_channel');
  channel.subscribe('undici:request:headers', ({ request, response }) => {
    if (posted(request)) { answered.add(request); answers.push(response.statusCode); }
  });
  // The viewer reads no response body. Dropping one that has not all arrived ends the request with an error after its
  // status, and a redirect it refuses does the same: the status is that request's answer.
  channel.subscribe('undici:request:error', ({ request, error }) => {
    if (posted(request) && !answered.has(request)) answers.push(typeof error.code === 'string' ? error.code : error.name);
  });
  return answers;
}

/**
 * @param {{process: string, reason: string}[]} queued the reports still in the viewer's queue
 * @param {number} seen how many reports the check has seen in that queue
 * @param {(number|string)[]|null} answers what keepAnswers kept, or null when it could not be read
 */
function unacknowledged(queued, seen, answers) {
  const tally = values => {
    const counts = new Map();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts].map(([value, count]) => count > 1 ? value + ' x' + count : String(value)).join(', ');
  };
  return queued.length + ' of ' + seen + ' reports still queued (' + tally(queued.map(r => r.process + ' ' + r.reason)) + '); '
    + (!answers ? 'the receiver\'s answers could not be read'
      : answers.length ? 'the receiver answered ' + tally(answers) : 'the receiver answered nothing');
}

module.exports = { keepAnswers, unacknowledged };
