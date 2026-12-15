const { execFile } = require("child_process");
const { promisify } = require("util");
const apps = require("../config/apps");
const { AppError } = require("./errors");
const { sanitizeLogText } = require("./logsService");

const defaultExecFileAsync = promisify(execFile);

let deployInProgress = false;

function isDeployInProgress() {
  return deployInProgress;
}

function resetDeployLockForTests() {
  deployInProgress = false;
}

async function runDeploy(deps = {}) {
  const execFileAsync = deps.execFileAsync || defaultExecFileAsync;
  const appsConfig = deps.apps || apps;

  if (deployInProgress) {
    throw new AppError("Ya existe un despliegue en proceso.", {
      code: "OPERATION_IN_PROGRESS",
      httpStatus: 409
    });
  }

  deployInProgress = true;

  try {
    const { stdout, stderr } = await execFileAsync(
      "/bin/bash",
      [appsConfig.api.deployScript],
      {
        timeout: 120000,
        maxBuffer: 1024 * 1024
      }
    );

    const rawOutput = String(stdout || stderr || "Sin salida");
    const sanitizedOutput = sanitizeLogText(rawOutput).slice(-1500);

    return {
      app: appsConfig.api.pm2Name,
      status: "completed",
      rawOutput,
      sanitizedOutput
    };
  } catch (error) {
    console.error("Error en deploy:", error.message || error);
    throw new AppError("Error durante el despliegue.", {
      code: "DEPLOY_ERROR",
      httpStatus: 500
    });
  } finally {
    deployInProgress = false;
  }
}

module.exports = {
  isDeployInProgress,
  resetDeployLockForTests,
  runDeploy
};
