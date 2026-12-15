class AppError extends Error {
  constructor(message, { code = "INTERNAL_ERROR", httpStatus = 500, details = undefined } = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

module.exports = {
  AppError
};
