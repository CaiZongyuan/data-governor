import { launchStudio } from '@data-governor/client';

// Electron reads the result over a private pipe. The launcher is never shown in a terminal.
try {
  const { url } = await launchStudio();
  process.stdout.write(url);
} catch {
  process.exitCode = 1;
}
