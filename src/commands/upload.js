import { createReadStream } from 'fs';
import { apiClient } from '../apiClient';
import { formatError } from '../formatError';
import { gatherFiles } from '../gatherFiles';


export const command = 'upload <paths..>';
export const describe = 'Upload JavaScript sourcemaps for a release';
export const builder = (args) => {
  args
    .usage('\nUsage: logrocket [-k <apikey>] upload [-r <release>] <paths..>')
    .option('r', {
      alias: 'release',
      type: 'string',
      describe: 'The release version for these files',
      demand: 'You must specify a release, use -r or --release',
    })
    .option('p', {
      alias: 'urlPrefix',
      type: 'string',
      default: '~/',
      describe: 'Sets a URL prefix in front of all files. Defaults to "~/"',
    })
    .demand(1, 'Missing upload path: e.g. logrocket upload -r 1.2.3 dist/')
    .help('help');
};

export const handler = async (args) => {
  const { paths, release, apikey, apihost, verbose, urlPrefix } = args;

  console.info(`Preparing to upload sourcemaps for release ${release} ...`);
  console.info('Gathering file list...');

  const client = apiClient({
    apikey,
    apihost,
    maxRetries: args['max-retries'],
    maxRetryDelay: args['max-retry-delay'],
    verbose,
  });
  await client.checkStatus();

  let failures = 0;
  let unconfirmed = 0;

  const uploadFile = async ({ path, name }) => {
    console.info(`Uploading: ${name}`);

    const filepath = `${urlPrefix.replace(/\/$/, '')}/${name}`;

    const data = {
      contents: () => createReadStream(path),
      data: { filepath },
      url: `releases/${encodeURIComponent(release)}/artifacts`,
    };

    try {
      const res = await client.uploadFile(data);

      if (!res.ok) {
        failures += 1;
        console.error(res.confirmFailed
          ? `Uploaded, but could not confirm: ${name}`
          : `Failed to upload: ${name}`);
        // Without --verbose, formatError only prints the hint repeated below.
        if (verbose) {
          await formatError(res, { verbose, exit: false });
        }
      } else if (res.confirmUnsupported) {
        unconfirmed += 1;
      }
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  };

  const fileList = await gatherFiles(paths);

  console.info(`Found ${fileList.length} file${fileList.length === 1 ? '' : 's'} ...`);
  if (verbose) {
    console.info(fileList.map(({ path }) => `- ${path}`).join('\n'));
  } else {
    console.info('Rerun command with --verbose to see file paths');
  }

  const CHUNK_SIZE = 10;
  for (let i = 0; i < fileList.length; i += CHUNK_SIZE) {
    await Promise.all(fileList.slice(i, i + CHUNK_SIZE).map(uploadFile));
  }

  if (failures > 0) {
    const hint = verbose ? '' : '. Rerun with --verbose for details';
    console.error(`Failed to upload ${failures} of ${fileList.length} file${fileList.length === 1 ? '' : 's'}${hint}`);
    process.exit(1);
  }

  if (unconfirmed > 0) {
    console.warn(`Uploaded ${unconfirmed} file${unconfirmed === 1 ? '' : 's'} that LogRocket did not confirm. They may not be used.`);
  }

  console.info('Success!');
};
