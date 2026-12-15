const { execFile } = require("child_process");
const { promisify } = require("util");
const { AppError } = require("./errors");

const defaultExecFileAsync = promisify(execFile);

const INSTANCE_ID = "i-050ba223a7a545362";
const REGION = "us-east-1";
const INSTANCE_NAME = "odoo-prod-server";

let rebootInProgress = false;

function isEc2RebootInProgress() {
  return rebootInProgress;
}

function resetEc2LockForTests() {
  rebootInProgress = false;
}

async function runAwsCli(args, execFileAsync = defaultExecFileAsync) {
  return execFileAsync("aws", args, {
    timeout: 30000,
    maxBuffer: 1024 * 1024
  });
}

async function getEc2Status(deps = {}) {
  const execFileAsync = deps.execFileAsync || defaultExecFileAsync;

  try {
    const { stdout } = await runAwsCli(
      [
        "ec2",
        "describe-instances",
        "--instance-ids", INSTANCE_ID,
        "--region", REGION,
        "--query", "Reservations[].Instances[].State.Name",
        "--output", "text"
      ],
      execFileAsync
    );

    const state = String(stdout || "").trim() || "unknown";

    return {
      instanceName: INSTANCE_NAME,
      instanceId: INSTANCE_ID,
      region: REGION,
      state
    };
  } catch (error) {
    console.error("Error EC2 status:", error.message || error);
    throw new AppError("No se pudo consultar la instancia EC2.", {
      code: "AWS_EC2_ERROR",
      httpStatus: 503
    });
  }
}

async function rebootEc2(deps = {}) {
  const execFileAsync = deps.execFileAsync || defaultExecFileAsync;

  if (rebootInProgress) {
    throw new AppError("Ya hay un reinicio EC2 en proceso.", {
      code: "OPERATION_IN_PROGRESS",
      httpStatus: 409
    });
  }

  rebootInProgress = true;

  try {
    await runAwsCli(
      [
        "ec2",
        "reboot-instances",
        "--instance-ids", INSTANCE_ID,
        "--region", REGION
      ],
      execFileAsync
    );

    return {
      instanceName: INSTANCE_NAME,
      instanceId: INSTANCE_ID,
      region: REGION,
      status: "reboot_requested"
    };
  } catch (error) {
    console.error("Error reiniciando EC2:", error.message || error);
    throw new AppError("No se pudo ejecutar el reinicio de EC2.", {
      code: "AWS_EC2_REBOOT_ERROR",
      httpStatus: 503
    });
  } finally {
    rebootInProgress = false;
  }
}

function formatEc2StatusTelegram(data) {
  return (
    "🖥 ESTADO EC2\n\n" +
    `Servidor: ${data.instanceName}\n` +
    `ID: ${data.instanceId}\n` +
    `Región: ${data.region}\n` +
    `Estado: ${data.state}`
  );
}

function formatEc2StatusCompact(data) {
  return `EC2 ${data.instanceName}: ${data.state}`;
}

module.exports = {
  INSTANCE_ID,
  REGION,
  INSTANCE_NAME,
  isEc2RebootInProgress,
  resetEc2LockForTests,
  getEc2Status,
  rebootEc2,
  formatEc2StatusTelegram,
  formatEc2StatusCompact
};
