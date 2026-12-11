'use strict';

const chalk = require('chalk');
const { handler } = require('../action-runner');
const { formatTable } = require('../output');

function formatSecretList(result) {
  const secrets = result || [];
  if (secrets.length === 0) return 'No secrets found.';
  const table = formatTable(secrets, [
    { label: 'ID', value: s => s.id },
    { label: 'NAME', value: s => s.name },
    { label: 'CATEGORY', value: s => s.category },
    { label: 'SOURCE', value: s => s.source },
    { label: 'NOTE', value: s => s.note || '' },
  ]);
  return `${table}\n\n${secrets.length} secret(s). Values are hidden — use "secret get <ref> --reveal" to print one.`;
}

function formatSecretDetail(secret) {
  const lines = [
    `${chalk.bold(secret.name)}  ${chalk.dim(`(id: ${secret.id})`)}`,
    `Category: ${secret.category}`,
    `Source: ${secret.source}`,
    `Note: ${secret.note || '(none)'}`,
    `Updated: ${secret.updatedAt || '-'}`,
    '',
    chalk.dim('Value: **** (hidden). Use --reveal to print the plaintext value.'),
  ];
  return lines.join('\n');
}

function formatCatalog(result, kind) {
  const items = (result && result[kind]) || [];
  if (items.length === 0) return `No ${kind} found.`;
  const rows = items.map(item => ({ id: item.id, name: item.name, hidden: item.hidden ? 'yes' : '' }));
  return formatTable(rows, [
    { label: 'ID', value: r => r.id },
    { label: 'NAME', value: r => r.name },
    { label: 'HIDDEN', value: r => r.hidden },
  ]);
}

function register(program) {
  const secretCmd = program
    .command('secret')
    .description('Read secrets from the local encrypted vault (read-only; add/edit in the app UI)');

  secretCmd
    .command('status')
    .description('Check whether the vault is initialized and system encryption is available')
    .action(handler(() => ({ action: 'vault.status' })));

  secretCmd
    .command('list')
    .description('List secret metadata — values are never included')
    .option('--category <ref>', 'Filter by category id or name')
    .option('--source <ref>', 'Filter by source platform id or name')
    .option('--search <text>', 'Search name, category, source, or note')
    .action(
      handler(options => ({
        action: 'vault.secret.list',
        params: {
          categoryRef: options.category,
          sourceRef: options.source,
          search: options.search,
        },
        humanFormatter: formatSecretList,
      }))
    );

  secretCmd
    .command('get <ref>')
    .description('Show a secret by id or name; plaintext only with --reveal')
    .option('--category <ref>', 'Disambiguate when the same name exists in multiple categories')
    .option('--reveal', 'Print the plaintext value (writes it to stdout — mind terminal history/logs)')
    .addHelpText(
      'after',
      '\nExamples:\n' +
        '  $ xiaoma-guohe secret get sk-openai-prod\n' +
        '  $ xiaoma-guohe secret get <id> --reveal\n' +
        '  $ KEY=$(xiaoma-guohe secret get <id> --reveal)\n'
    )
    .action(
      handler((ref, options) => {
        if (options.reveal) {
          return {
            action: 'vault.secret.reveal',
            params: { ref, categoryRef: options.category },
            // 明文必须原样输出，供 $(...) 捕获；不做任何表格式化或遮挡
            humanFormatter: result => result.value,
          };
        }
        return {
          action: 'vault.secret.get',
          params: { ref, categoryRef: options.category },
          humanFormatter: formatSecretDetail,
        };
      })
    );

  secretCmd
    .command('categories')
    .description('List categories (id or name can be passed to --category)')
    .action(handler(() => ({ action: 'vault.catalog', humanFormatter: r => formatCatalog(r, 'categories') })));

  secretCmd
    .command('sources')
    .description('List source platforms (id or name can be passed to --source)')
    .action(handler(() => ({ action: 'vault.catalog', humanFormatter: r => formatCatalog(r, 'sources') })));
}

module.exports = { register };
