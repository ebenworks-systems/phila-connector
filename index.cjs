// phila-connector, CommonJS entry. The DHIS2 client is an ES module: loadDhis2() imports it.
// MIT licence. Copyright (c) 2026 Ebenworks Systems (Private) Limited.
'use strict';

module.exports = {
  /** FHIR R4 export and import: collectionBundle, transactionBundle, serverResources, pushBundle, fromBundle. */
  fhir: require('./src/fhir.js'),
  /** CSV reading, the checks and duplicate search for every import, and building the records. */
  importer: require('./src/importer.js'),
  /** Resolves with { createDhis2Client, dhis2FromEnv, readSummary, payloadHash, Dhis2Error }. */
  loadDhis2: () => import('./src/dhis2-client.mjs'),
};
