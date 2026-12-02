'use strict';

const chalk = require('chalk');
const { handler } = require('../action-runner');

function register(program) {
  program
    .command('status')
    .description('Check whether 小马过河Ai-ToolBox is reachable through the local CLI bridge (run this first).')
    .addHelpText(
      'after',
      '\nExamples:\n' +
        '  $ xiaoma-guohe status\n' +
        '  $ xiaoma-guohe status --json\n'
    )
    .action(
      handler(() => ({
        action: 'system.ping',
        humanFormatter: () => chalk.green('小马过河Ai-ToolBox is reachable.'),
      }))
    );
}

module.exports = { register };
