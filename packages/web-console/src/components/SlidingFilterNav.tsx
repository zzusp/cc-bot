import {useLayoutEffect,useRef,useState} from 'react';

export function SlidingFilterNav({active, label, items, controls}: {active: string; label: string; items: readonly {value:string; label:string; href:string}[]; controls?:string}) {
  const nav = useRef<HTMLElement>(null);
  const [position,setPosition] = useState<{x:number;y:number;width:number;height:number} | null>(null);
  useLayoutEffect(() => {
    const element=nav.current;
    const selected=element?.querySelector<HTMLAnchorElement>('a[aria-current="page"]');
    if (!element || !selected) {setPosition(null); return;}
    const measure=()=>{
      const next={x:selected.offsetLeft,y:selected.offsetTop,width:selected.offsetWidth,height:selected.offsetHeight};
      setPosition(previous=>previous && previous.x===next.x && previous.y===next.y
        && previous.width===next.width && previous.height===next.height ? previous : next);
    };
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(element);
    element.querySelectorAll('a').forEach(link=>observer.observe(link));
    return ()=>observer.disconnect();
  },[active]);
  return <nav ref={nav} className="filter-tabs sliding-filter-tabs" aria-label={label}>
    {position && <span className="sliding-filter-indicator" aria-hidden="true" style={{
      transform:'translate(' + position.x + 'px, ' + position.y + 'px)',width:position.width,height:position.height
    }}/>}
    {items.map(({value,label,href})=><a key={value} href={href} aria-current={active===value?'page':undefined} aria-controls={controls}>{label}</a>)}
  </nav>;
}
