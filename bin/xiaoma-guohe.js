#!/usr/bin/env node
'use strict';

const { Command } = require('commander');

const pkg = require('../package.json');
const statusCommand = require('./lib/commands/status');
const promptCommand = require('./lib/commands/prompt');
const categoryCommand = require('./lib/commands/category');
const statsCommand = require('./lib/commands/stats');
const secretCommand = require('./lib/commands/secret');

const program = new Command();

program
  .name('xiaoma-guohe')
  .description(
    'Local CLI for 小马过河Ai-ToolBox — create, read, update, and "挖空" (fill-in-the-blank) prompts ' +
      'from the terminal, for use by coding agents (e.g. Claude Code) or shell scripts.\n\n' +
      '小马过河Ai-ToolBox stores data only inside its desktop app, so this CLI talks to a running copy ' +
      'of the app over a local, token-authenticated loopback connection. That connection is ' +
      'OFF by default — turn it on once in 小马过河Ai-ToolBox under Settings → Local CLI → ' +
      '"Enable local CLI access", then run "xiaoma-guohe status" to verify.'
  )
  .version(pkg.version)
  .option('--json', 'Output machine-readable JSON instead of human-readable text');

program.addHelpText(
  'after',
  '\n' +
    'The "挖空" workflow (turning a plain prompt into a fill-in-the-blank template):\n' +
    '  1. Write {{name}} placeholders directly in the prompt content.\n' +
    '  2. Run "xiaoma-guohe prompt variable sync <id>" to auto-create a variable for each placeholder,\n' +
    '     or "xiaoma-guohe prompt variable add <id> --name <name> ..." to define one with a specific type.\n' +
    '  3. Run "xiaoma-guohe prompt fill <id> --var name=value" to render the final text.\n\n' +
    'Getting started:\n' +
    '  $ xiaoma-guohe status\n' +
    '  $ xiaoma-guohe prompt list\n' +
    '  $ xiaoma-guohe prompt create --title "Bug report" --content "Summarize: {{topic}}"\n' +
    '  $ xiaoma-guohe --help                 # this overview\n' +
    '  $ xiaoma-guohe prompt --help          # prompt subcommands\n' +
    '  $ xiaoma-guohe prompt create --help   # flags + examples for one subcommand\n'
);

statusCommand.register(program);
promptCommand.register(program);
categoryCommand.register(program);
statsCommand.register(program);
secretCommand.register(program);

program.parseAsync(process.argv).catch(error => {
  process.stderr.write(`Unexpected error: ${error && error.message ? error.message : error}\n`);
  process.exitCode = 1;
});
