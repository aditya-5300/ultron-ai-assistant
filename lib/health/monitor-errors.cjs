const messages = Object.freeze({
  REQUEST_DENIED: 'Monitoring request not permitted.',
  INVALID_REQUEST: 'Invalid monitoring request.',
  COLLECTOR_REQUIRED: 'Start the collector first.',
  RECORD_UNAVAILABLE: 'The requested monitoring record is unavailable.',
  ACTION_FAILED: 'Monitoring request failed.',
});

function publicMessage(code) {
  return typeof code === 'string' && Object.hasOwn(messages, code) ? messages[code] : messages.ACTION_FAILED;
}

function publicFailure(code, status = 400) {
  return Response.json({ code: typeof code === 'string' && Object.hasOwn(messages, code) ? code : 'ACTION_FAILED' }, { status });
}

module.exports = { publicMessage, publicFailure };
