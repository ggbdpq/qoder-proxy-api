#!/usr/bin/env node
import process from 'node:process';
import { loadConfig, loadEnvFile } from './config.js';
import { createServer } from './server.js';

loadEnvFile();

const config = loadConfig();
const server = createServer(config);
server.listen(config.port, config.host, () => {
  console.log(`qoder-proxy-api listening on http://${config.host}:${config.port}`);
  console.log(`models: ${Object.keys(config.modelMap).join(', ')}`);
  console.log(`qoder cloud base: ${config.qoderApiBaseUrl}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
