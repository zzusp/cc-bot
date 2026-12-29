import {createContext, useContext} from 'react';
import {RiMoonClearFill} from '@remixicon/react';
export interface AssistantBrand {name: string; icon: 'cc-bot' | 'moon' | 'star' | 'robot' | 'leaf'}
export const defaultBrand: AssistantBrand = {name:'CC Bot',icon:'cc-bot'};
export const AssistantBrandContext = createContext<AssistantBrand>(defaultBrand);
export const useAssistantBrand = () => useContext(AssistantBrandContext);
const brandGlyph = (icon: Exclude<AssistantBrand['icon'], 'cc-bot'>) => ({moon:'☾',star:'✦',robot:'🤖',leaf:'❧'}[icon] || '☾');

export function BrandSymbol({icon, avatar = false}: {icon: AssistantBrand['icon']; avatar?: boolean}) {
  if (icon === 'cc-bot') return <span className="cc-bot-mark" aria-hidden="true" />;
  if (icon === 'moon') return avatar ? 'N' : <RiMoonClearFill />;
  return brandGlyph(icon);
}
