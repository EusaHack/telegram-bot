const {
  SSMClient,
  SendCommandCommand,
  GetCommandInvocationCommand
} = require("@aws-sdk/client-ssm");
const { AppError } = require("./errors");
const { sanitizeLogText } = require("./logsService");

const INSTANCE_ID = "i-050ba223a7a545362";
const DOCUMENT_NAME = "RestartOdooProduction";
const REGION = "us-east-1";
const CONTAINER_NAME = "odoo-app-prod";
const INSTANCE_NAME = "odoo-prod-server";

let defaultSsmClient = null;
let odooRestartInProgress = false;

function getDefaultSsmClient() {
  if (!defaultSsmClient) {
    defaultSsmClient = new SSMClient({ region: REGION });
  }
  return defaultSsmClient;
}

function isOdooRestartInProgress() {
  return odooRestartInProgress;
}

function resetOdooLockForTests() {
  odooRestartInProgress = false;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function restartOdoo(
  { comment = "Reinicio solicitado desde bot", onCommandSent = null } = {},
  deps = {}
) {
  if (odooRestartInProgress) {
    throw new AppError("Ya hay un reinicio de Odoo en proceso.", {
      code: "OPERATION_IN_PROGRESS",
      httpStatus: 409
    });
  }

  const ssm = deps.ssmClient || getDefaultSsmClient();
  const sleep = deps.sleep || defaultSleep;
  const maxAttempts = typeof deps.maxAttempts === "number" ? deps.maxAttempts : 36;
  const pollIntervalMs = typeof deps.pollIntervalMs === "number" ? deps.pollIntervalMs : 5000;

  odooRestartInProgress = true;
  let commandId = null;

  try {
    const response = await ssm.send(
      new SendCommandCommand({
        InstanceIds: [INSTANCE_ID],
        DocumentName: DOCUMENT_NAME,
        Comment: comment
      })
    );

    commandId = response.Command?.CommandId || null;
    if (!commandId) {
      throw new AppError("AWS no devolvió un CommandId.", {
        code: "AWS_SSM_ERROR",
        httpStatus: 503
      });
    }

    if (typeof onCommandSent === "function") {
      await onCommandSent(commandId);
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await sleep(pollIntervalMs);

      let result;
      try {
        result = await ssm.send(
          new GetCommandInvocationCommand({
            CommandId: commandId,
            InstanceId: INSTANCE_ID
          })
        );
      } catch (error) {
        if (error && error.name === "InvocationDoesNotExist") {
          continue;
        }
        throw error;
      }

      if (
        result.Status === "Pending" ||
        result.Status === "InProgress" ||
        result.Status === "Delayed"
      ) {
        continue;
      }

      if (result.Status === "Success") {
        const healthy = String(result.StandardOutputContent || "").includes("ODOO_HEALTHY");
        return {
          commandId,
          container: CONTAINER_NAME,
          instance: INSTANCE_NAME,
          status: "Success",
          healthy
        };
      }

      return {
        commandId,
        container: CONTAINER_NAME,
        instance: INSTANCE_NAME,
        status: String(result.Status || "Failed"),
        healthy: false,
        errorDetail: sanitizeLogText(result.StandardErrorContent || "Sin detalle").slice(0, 1500)
      };
    }

    return {
      commandId,
      container: CONTAINER_NAME,
      instance: INSTANCE_NAME,
      status: "TimedOut",
      healthy: false
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error("Error SSM Odoo:", error.message || error);
    const wrapped = new AppError("No se pudo completar la operación SSM.", {
      code: "AWS_SSM_ERROR",
      httpStatus: 503,
      details: commandId ? { commandId } : undefined
    });
    wrapped.commandId = commandId;
    wrapped.causeMessage = error.message;
    throw wrapped;
  } finally {
    odooRestartInProgress = false;
  }
}

module.exports = {
  INSTANCE_ID,
  DOCUMENT_NAME,
  REGION,
  CONTAINER_NAME,
  INSTANCE_NAME,
  isOdooRestartInProgress,
  resetOdooLockForTests,
  restartOdoo
};
