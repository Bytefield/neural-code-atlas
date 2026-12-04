#!/usr/bin/env node

import { Command } from 'commander';
import { registerTraceCommands } from './trace-commands.js';

const { version } = require('../package.json') as { version: string };

const program = new Command()
  .name('atlas-trace')
  .description('Extract and analyze Claude Code corpus events')
  .version(version);

registerTraceCommands(program);
program.parse(process.argv);
