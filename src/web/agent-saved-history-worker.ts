import { parentPort, workerData } from 'node:worker_threads';
import { readSavedAgentHistory, type SavedAgentRequest } from './agent-saved-history.js';

void readSavedAgentHistory(workerData as SavedAgentRequest)
  .then((result) => parentPort?.postMessage({ result }))
  .catch(() => parentPort?.postMessage({ failed: true }));
