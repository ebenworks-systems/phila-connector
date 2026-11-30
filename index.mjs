// phila-connector, ES module entry: the FHIR R4 mapping, the importer's checks and the DHIS2 client.
// MIT licence. Copyright (c) 2026 Ebenworks Systems (Private) Limited.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** FHIR R4 export and import: collectionBundle, transactionBundle, serverResources, pushBundle, fromBundle. */
export const fhir = require('./src/fhir.js');

/** CSV reading, the checks and duplicate search for every import, and building the records. */
export const importer = require('./src/importer.js');

export { createDhis2Client, dhis2FromEnv, readSummary, payloadHash, Dhis2Error } from './src/dhis2-client.mjs';
