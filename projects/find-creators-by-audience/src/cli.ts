import 'dotenv/config';

import { main } from './main.js';

process.exitCode = await main({ argv: process.argv.slice(2) });
