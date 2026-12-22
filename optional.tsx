// Native integrations are excluded from the public host.
const Empty = (_props:any) => null
export default Empty
export const NetworkTile=Empty, QuotaPanel=Empty, QuotaSettings=Empty
export const NetworkTiles=({children}:any)=>children
export const isQuotaSource=(..._args:any[])=>false
export function useQuotaSettings():any {
  return [{visible:false,manual:true,hidden:[],interval:90},()=>{}]
}
