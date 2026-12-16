import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

function KeyBar() {
  const [key, setKey] = useState(localStorage.getItem('ai_api_key') || '');
  const [showInfo, setShowInfo] = useState(false);
  return (
    <div style={{position:'sticky',top:0,zIndex:50,background:'#111827',borderBottom:'1px solid #1f2937',padding:'10px 16px',display:'flex',gap:10,alignItems:'center',justifyContent:'center',flexWrap:'wrap'}}>
      <input type="password" value={key} placeholder="API ключ"
        onChange={e=>{setKey(e.target.value);localStorage.setItem('ai_api_key',e.target.value.trim())}}
        style={{background:'#1f2937',color:'#fff',border:'1px solid #374151',borderRadius:10,padding:'9px 14px',fontSize:14,width:320,maxWidth:'80vw',outline:'none'}} />
      <button onClick={()=>setShowInfo(!showInfo)} title="Информация"
        style={{background:'none',border:'1px solid #374151',color:'#9ca3af',borderRadius:'50%',width:28,height:28,cursor:'pointer',fontSize:14}}>i</button>
      {showInfo && (
        <div style={{width:'100%',maxWidth:640,color:'#9ca3af',fontSize:13,lineHeight:1.55,textAlign:'center'}}>
          Подойдёт ключ Gemini, OpenAI, Anthropic или OpenRouter — провайдер определится сам.
          Ключ хранится только в твоём браузере и уходит напрямую провайдеру.
          Бесплатный ключ Gemini: <a href="https://aistudio.google.com/apikey" target="_blank" style={{color:'#e5e7eb'}}>aistudio.google.com/apikey</a>.
          Карту к нему не привязывай — тогда счёт прийти не может, при лимите просто будет отказ.
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<><KeyBar/><App/></>);
