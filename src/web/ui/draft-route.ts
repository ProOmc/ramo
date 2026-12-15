// The text of the unsent new conversation predates route persistence. Match it
// to the route snapshot before trusting a model, workspace or memory boundary.
export interface DraftRoute {
  model: string;
  mode: 'assistant' | 'project';
  memoryIsolation: boolean;
  thinking: 'on' | 'off';
  cwd?: string;
  title?: string;
  contextWindow?: number;
  temperature?: number;
}
export const emptyDraftRoute = (): DraftRoute => ({model:'',mode:'assistant',memoryIsolation:true,thinking:'on'});
const routeKey='ramo-web-new-draft-route-v1';
export function savedDraftText(): string {
  try {return localStorage.getItem('ramo-chat-draft:__draft') || '';} catch {return '';}
}
export function readDraftRoute(text:string):DraftRoute {
  try {
    const saved=JSON.parse(localStorage.getItem(routeKey) || 'null'), r=saved?.route;
    if(saved?.text!==text || typeof r?.model!=='string' || typeof r.memoryIsolation!=='boolean' ||
       !['assistant','project'].includes(r.mode) || !['on','off'].includes(r.thinking) ||
       (r.mode==='project' && (typeof r.cwd!=='string' || !r.cwd.trim()))) return emptyDraftRoute();
    return {model:r.model,mode:r.mode,memoryIsolation:r.memoryIsolation,thinking:r.thinking,
      ...(r.mode==='project'?{cwd:r.cwd}:{}),...(typeof r.title==='string'?{title:r.title}:{}),
      ...(Number.isFinite(r.contextWindow)?{contextWindow:r.contextWindow}:{}),
      ...(Number.isFinite(r.temperature)?{temperature:r.temperature}:{})};
  } catch {return emptyDraftRoute();}
}
export function saveDraftRoute(text:string,route:DraftRoute) {
  try {localStorage.setItem(routeKey,JSON.stringify({text,route}));} catch { /* stale or missing snapshots require reconfirmation after a reload */ }
}
export function discardDraftRoute(){
  try {localStorage.removeItem(routeKey);} catch { /* best effort */ }
}
