import type { LearningAction, LearningCreate } from '@data-governor/protocol/learn';
import type { LearningService as StudioLearning } from '../../../apps/studio-server/src/learn/learning.ts';

export class LearningService {
  readonly #options: ConstructorParameters<typeof StudioLearning>;
  #service?: Promise<StudioLearning>;

  constructor(...options: ConstructorParameters<typeof StudioLearning>) {
    this.#options = options;
  }

  #load() {
    return this.#service ??= import('../../../apps/studio-server/src/learn/learning.ts')
      .then(({ LearningService }) => new LearningService(...this.#options));
  }

  async create(input: LearningCreate) {
    return (await this.#load()).create(input);
  }

  async state(path: string, agent: boolean) {
    return (await this.#load()).state(path, agent);
  }

  async act(input: LearningAction, agent: boolean) {
    return (await this.#load()).act(input, agent);
  }
}
