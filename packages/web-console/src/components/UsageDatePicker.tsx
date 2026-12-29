import {useEffect,useRef,useState,type KeyboardEvent} from 'react';
import {RiArrowLeftSLine,RiArrowRightSLine,RiCalendarLine} from '@remixicon/react';
import {IconButton} from './BoardPrimitives';

const toDate=(value:string)=>new Date(value+'T00:00:00Z');
const iso=(date:Date)=>date.toISOString().slice(0,10);
const shiftDay=(value:string,offset:number)=>iso(new Date(toDate(value).getTime()+offset*86400000));
const monthOf=(value:string)=>value.slice(0,7)+'-01';
const shiftMonth=(value:string,offset:number)=>{
 const date=toDate(monthOf(value));date.setUTCMonth(date.getUTCMonth()+offset);return iso(date);
};
const monthEnd=(month:string)=>shiftDay(shiftMonth(month,1),-1);
const monthTitle=(month:string)=>`${Number(month.slice(0,4))}年 ${Number(month.slice(5,7))}月`;
const fullDate=(date:string)=>`${Number(date.slice(0,4))}年${Number(date.slice(5,7))}月${Number(date.slice(8,10))}日`;
const week=['一','二','三','四','五','六','日'];

export function UsageDatePicker({value,min,max,onChange}:{value:string;min?:string;max:string;onChange:(date:string)=>void}){
 const [open,setOpen]=useState(false),[month,setMonth]=useState(()=>monthOf(value)),[active,setActive]=useState(value);
 const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),focusDay=useRef(false);
 const close=(restore=false)=>{setOpen(false);if(restore)trigger.current?.focus();};
 const bound=(date:string)=>min&&date<min?min:date>max?max:date;
 const select=(date:string)=>{onChange(date);close(true);};
 const launch=()=>{if(open){close(true);return;}setMonth(monthOf(value));setActive(value);focusDay.current=true;setOpen(true);};
 useEffect(()=>{
  if(!open)return;
  const outside=(event:PointerEvent)=>{if(root.current&&!root.current.contains(event.target as Node))setOpen(false);};
  document.addEventListener('pointerdown',outside);
  return()=>document.removeEventListener('pointerdown',outside);
 },[open]);
 useEffect(()=>{
  if(open&&focusDay.current){focusDay.current=false;root.current?.querySelector<HTMLButtonElement>(`[data-date="${active}"]`)?.focus();}
 },[open,active,month]);
 const stepMonth=(offset:number)=>{
  const next=shiftMonth(month,offset);setMonth(next);setActive(bound(next));
 };
 const keyDay=(event:KeyboardEvent<HTMLButtonElement>,date:string)=>{
  const dow=(toDate(date).getUTCDay()+6)%7;
  let next:string;
  switch(event.key){
   case 'ArrowLeft':next=shiftDay(date,-1);break;
   case 'ArrowRight':next=shiftDay(date,1);break;
   case 'ArrowUp':next=shiftDay(date,-7);break;
   case 'ArrowDown':next=shiftDay(date,7);break;
   case 'Home':next=shiftDay(date,-dow);break;
   case 'End':next=shiftDay(date,6-dow);break;
   case 'PageUp':next=shiftMonth(date,event.shiftKey?-12:-1);break;
   case 'PageDown':next=shiftMonth(date,event.shiftKey?12:1);break;
   default:return;
  }
  event.preventDefault();next=bound(next);focusDay.current=true;setActive(next);setMonth(monthOf(next));
 };
 const start=shiftDay(month,-((toDate(month).getUTCDay()+6)%7));
 return <div className="usage-date-picker" ref={root} onKeyDown={event=>{if(open&&event.key==='Escape'){event.preventDefault();event.stopPropagation();close(true);}}}>
  <button type="button" ref={trigger} className="usage-date-trigger" aria-label={`选择统计日期，当前 ${fullDate(value)}`} aria-haspopup="dialog" aria-expanded={open} onClick={launch}><span>{value}</span><RiCalendarLine size={15} aria-hidden="true"/></button>
  {open&&<div className="usage-date-popover" role="dialog" aria-label="选择统计日期">
   <div className="usage-calendar-heading"><IconButton label="上个月" disabled={!!min&&monthEnd(shiftMonth(month,-1))<min} onClick={()=>stepMonth(-1)}><RiArrowLeftSLine size={18}/></IconButton><strong aria-live="polite">{monthTitle(month)}</strong><IconButton label="下个月" disabled={shiftMonth(month,1)>max} onClick={()=>stepMonth(1)}><RiArrowRightSLine size={18}/></IconButton></div>
   <div className="usage-calendar-grid" role="grid" aria-label={monthTitle(month)}>
    <div className="usage-calendar-row" role="row">{week.map(label=><span key={label} role="columnheader">{label}</span>)}</div>
    {Array.from({length:6},(_,r)=><div key={r} className="usage-calendar-row" role="row">{Array.from({length:7},(_,c)=>{
     const date=shiftDay(start,r*7+c),selected=date===value,disabled=!!min&&date<min||date>max;
     return <div role="gridcell" aria-selected={selected} key={date}><button type="button" className="usage-calendar-day" data-date={date} data-outside={monthOf(date)!==month} data-selected={selected} aria-label={fullDate(date)} aria-current={date===max?'date':undefined} disabled={disabled} tabIndex={active===date?0:-1} onKeyDown={e=>keyDay(e,date)} onFocus={()=>setActive(date)} onClick={()=>select(date)}>{Number(date.slice(8,10))}</button></div>;
    })}</div>)}
   </div>
  </div>}
 </div>;
}