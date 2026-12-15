const { execFile } = require("child_process");
const path = require("path");
const { AppError } = require("./errors");

const SCRIPT_PATH = path.resolve(__dirname, "../scripts/cambiar_cita.py");

// Exactamente los mismos estados definidos en commands/cita.js y scripts/cambiar_cita.py.
// No se amplían permisos automáticamente.
const ESTADOS_PERMITIDOS = new Set([
  "draft",
  "queued",
  "pending",
  "arrived",
  "sample_start",
  "cancelled"
]);

const runningAppointments = new Set();

function resetCitaLocksForTests() {
  runningAppointments.clear();
}

function validateCitaInput(appointmentIdInput, stateInput) {
  let id;
  if (typeof appointmentIdInput === "number") {
    if (!Number.isInteger(appointmentIdInput) || appointmentIdInput <= 0 || !Number.isSafeInteger(appointmentIdInput)) {
      throw new AppError("ID de cita inválido.", {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      });
    }
    id = appointmentIdInput;
  } else if (typeof appointmentIdInput === "string") {
    const trimmed = appointmentIdInput.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new AppError("ID de cita inválido.", {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      });
    }
    id = Number(trimmed);
    if (!Number.isSafeInteger(id)) {
      throw new AppError("ID fuera de rango.", {
        code: "VALIDATION_ERROR",
        httpStatus: 400
      });
    }
  } else {
    throw new AppError("ID de cita inválido.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }

  if (typeof stateInput !== "string") {
    throw new AppError("Estado no permitido.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }

  const state = stateInput.trim().toLowerCase();
  if (!ESTADOS_PERMITIDOS.has(state)) {
    throw new AppError("Estado no permitido.", {
      code: "VALIDATION_ERROR",
      httpStatus: 400
    });
  }

  return { appointmentId: id, state };
}

function runPythonCita(appointmentId, state, deps = {}) {
  const execFileFn = deps.execFile || execFile;
  const scriptPath = deps.scriptPath || SCRIPT_PATH;
  const pythonBin = deps.pythonBin || "python3";

  return new Promise((resolve, reject) => {
    execFileFn(
      pythonBin,
      [scriptPath, String(appointmentId), state],
      {
        timeout: 60000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env }
      },
      (error, stdout, stderr) => {
        if (stderr) {
          console.error("Python stderr:", String(stderr).trim());
        }

        if (stdout && String(stdout).trim()) {
          try {
            return resolve(JSON.parse(String(stdout).trim()));
          } catch {
            // Fall through to error handling
          }
        }

        if (error) {
          console.error("Python:", stderr || stdout || error.message);
          return reject(
            new AppError("Falló la ejecución de Python.", {
              code: "CITA_EXECUTION_ERROR",
              httpStatus: 503
            })
          );
        }

        reject(
          new AppError("Respuesta inválida de Python.", {
            code: "CITA_INVALID_RESPONSE",
            httpStatus: 502
          })
        );
      }
    );
  });
}

async function updateCitaState({ appointmentId, state }, deps = {}) {
  const validated = validateCitaInput(appointmentId, state);
  const lockKey = String(validated.appointmentId);

  if (runningAppointments.has(lockKey)) {
    throw new AppError("Ya hay una actualización en curso para esta cita.", {
      code: "OPERATION_IN_PROGRESS",
      httpStatus: 409
    });
  }

  runningAppointments.add(lockKey);

  try {
    const raw = await runPythonCita(validated.appointmentId, validated.state, deps);

    // Nunca exponer datos clínicos (paciente/doctor) en la salida estructurada.
    return {
      ok: Boolean(raw.ok),
      message: String(raw.mensaje || (raw.ok ? "Estado actualizado." : "No se pudo actualizar la cita.")),
      appointmentId: raw.id_cita ?? validated.appointmentId,
      previousState: raw.estado_anterior ?? null,
      newState: raw.estado_nuevo ?? null
    };
  } finally {
    runningAppointments.delete(lockKey);
  }
}

module.exports = {
  SCRIPT_PATH,
  ESTADOS_PERMITIDOS,
  resetCitaLocksForTests,
  validateCitaInput,
  updateCitaState
};
