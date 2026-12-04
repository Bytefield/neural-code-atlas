#!/usr/bin/env node

import { Command } from 'commander';
import { registerBriefCommands } from './brief/commands.js';

const { version } = require('../package.json') as { version: string };
const program = new Command()
  .name('atlas-brief')
  .description('Generate context briefs for coding tasks')
  .version(version);

registerBriefCommands(program);
program.parse(process.argv);
