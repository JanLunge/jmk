// How a page gets hold of the wizard it belongs to. In a file of its own, so
// that the pages do not import useWizard.ts, which imports them (steps.ts).
import { inject, type InjectionKey } from 'vue'
import type { Wizard } from './useWizard'

export const wizardKey: InjectionKey<Wizard> = Symbol('wizard')

/** The wizard a step belongs to. */
export function useWizard(): Wizard {
  const wizard = inject(wizardKey)
  if (!wizard) throw new Error('A wizard step outside the wizard')
  return wizard
}
