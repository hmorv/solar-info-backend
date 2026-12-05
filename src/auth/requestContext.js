const AUTH_CONTEXT = Symbol('dxsunAuthenticationContext');

function setAuthenticationContext(req, context) {
  Object.defineProperty(req, AUTH_CONTEXT, {
    configurable: false,
    enumerable: false,
    writable: false,
    value: Object.freeze(context),
  });
}

function getAuthenticationContext(req) {
  return req[AUTH_CONTEXT] || null;
}

module.exports = {
  getAuthenticationContext,
  setAuthenticationContext,
};
