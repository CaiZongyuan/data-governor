import { generateNorthstar } from '@data-governor/compute/northstar';

const [directory, scale = 'mini', seed = '202603'] = process.argv.slice(2);
if (!directory || !['mini', 'standard', 'large', 'benchmark'].includes(scale)) {
  throw new Error('Usage: node examples/northstar/generate.ts <directory> [mini|standard|large|benchmark] [seed]');
}
const generated = await generateNorthstar(directory, scale as Parameters<typeof generateNorthstar>[1], Number(seed));
console.log(JSON.stringify(generated, null, 2));
