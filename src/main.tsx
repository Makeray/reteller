import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

function KeyBar() {
  const [key, setKey] = useState(localStorage.getItem('ai_api_key') || '');
  const [showInfo, setShowInfo] = useState(false);
  return (
    <div style={{position:'relative',background:'#f7f2ea',borderBottom:'1px solid #e8ded0',padding:'10px 16px',display:'flex',gap:10,alignItems:'center',justifyContent:'flex-end'}}>
      <input type="password" value={key} placeholder="API ключ"
        onChange={e=>{setKey(e.target.value);localStorage.setItem('ai_api_key',e.target.value.trim())}}
        style={{background:'#fff',color:'#3f2d20',border:'1px solid #ddd0bf',borderRadius:10,padding:'8px 14px',fontSize:14,width:260,maxWidth:'70vw',outline:'none'}} />
      <button onClick={()=>setShowInfo(!showInfo)} title="Информация"
        style={{background:'#fff',border:'1px solid #ddd0bf',color:'#8a6a4f',borderRadius:'50%',width:28,height:28,cursor:'pointer',fontSize:14,flexShrink:0}}>i</button>
      {showInfo && (
        <div style={{position:'absolute',top:52,right:16,zIndex:60,width:340,maxWidth:'90vw',background:'#fff',border:'1px solid #e8ded0',borderRadius:14,padding:'14px 16px',color:'#6b5744',fontSize:13,lineHeight:1.55,boxShadow:'0 12px 32px rgba(80,55,30,.16)'}}>
          Подойдёт ключ Gemini, OpenAI, Anthropic или OpenRouter — провайдер определится сам.
          Ключ хранится только в твоём браузере и уходит напрямую провайдеру.
          Бесплатный ключ Gemini: <a href="https://aistudio.google.com/apikey" target="_blank" style={{color:'#8a4b2a'}}>aistudio.google.com/apikey</a>.
          Карту к нему не привязывай — тогда счёт прийти не может, при лимите просто будет отказ.
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<><KeyBar/><App/></>);
