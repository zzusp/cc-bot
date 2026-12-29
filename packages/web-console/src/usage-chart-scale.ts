/** Four even intervals, rounded up to readable token quantities. */
export function usageChartScale(tokens:readonly number[]) {
 const maximum=Math.max(0,...tokens),rough=maximum/4;
 const magnitude=10**Math.floor(Math.log10(Math.max(1,rough)));
 const interval=Math.ceil(Math.max(1,([1,1.25,1.5,2,2.5,3,4,5,7.5,10].find(n=>n*magnitude>=rough)??10)*magnitude));
 return {max:interval*4,ticks:[4,3,2,1,0].map(n=>n*interval)};
}

export function usageTickLabel(value:number) {
 const unit=value>=1e9?[1e9,'B'] as const:value>=1e6?[1e6,'M'] as const:value>=1e3?[1e3,'K'] as const:[1,''] as const;
 return String(Number((value/unit[0]).toFixed(3)))+unit[1];
}