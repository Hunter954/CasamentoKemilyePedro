const { Boom } = require('@hapi/boom');
const qrcode = require('qrcode');
const db = require('./db');
const { receiveContacts } = require('./contact-import');
let sock=null, starting=false, reconnectTimer=null;
const sessionId=process.env.WA_SESSION_ID || 'kemily-pedro-casamento';
const state={ready:false,qr:null,status:'Aguardando início',lastError:null,connectedAt:null,lastQrAt:null,phone:null};
function normalizePhone(v){const raw=String(v||'').trim();const d=raw.replace(/\D/g,''); if(!d)return ''; return !raw.startsWith('+')&&(d.length===10||d.length===11)?`55${d}`:d;}
async function resolveRecipient(socket, phone) {
  const number = normalizePhone(phone);
  if (!/^[1-9]\d{7,14}$/.test(number)) {
    throw new Error('Telefone inválido. Confira o código do país e o DDD.');
  }

  const legacyMobile = /^(55\d{2})([6-9]\d{7})$/.exec(number);
  const alternate = legacyMobile ? legacyMobile[1] + '9' + legacyMobile[2] : null;
  const allowed = new Set([number, alternate].filter(Boolean).map(candidate => `${candidate}@s.whatsapp.net`));
  for (const candidate of [number, alternate].filter(Boolean)) {
    const registrations = await socket.onWhatsApp(candidate);
    const recipient = registrations?.find(entry => entry.exists && allowed.has(entry.jid));
    if (recipient) {
      // The verified phone lookup can return a WhatsApp-assigned identity for encryption.
      const lid = recipient.lid;
      return typeof lid === 'string' && /^[1-9]\d{5,19}@lid$/.test(lid) ? lid : recipient.jid;
    }
  }
  throw new Error('O WhatsApp não confirmou o cadastro deste telefone. Confira o DDD e o número do contato.');
}

async function sendToRecipient(phone, content) {
  const socket = sock;
  if (!socket || !state.ready) {
    throw new Error('WhatsApp desconectado. Abra Conexão WhatsApp para conferir a sessão.');
  }
  let stage = 'consulta do destinatário';
  try {
    const recipient = await resolveRecipient(socket, phone);
    if (sock !== socket || !state.ready) throw new Error('A conexão caiu antes do envio. Tente novamente após reconectar.');
    stage = 'envio';
    const result = await socket.sendMessage(recipient, content);
    if (!result?.key?.id) throw new Error('O WhatsApp não confirmou o envio.');
    return { id: result.key.id, remoteJid: result.key.remoteJid || recipient };
  } catch (error) {
    const status = error?.output?.statusCode;
    if (status === 400 || /^bad[ -]request$/i.test(error?.message || '')) {
      console.warn('[WhatsApp] Solicitação recusada na etapa de %s', stage);
      throw new Error(`O WhatsApp recusou a solicitação na etapa de ${stage}. Confira o número do contato e a conexão antes de tentar novamente.`);
    }
    throw error;
  }
}
async function authState(baileys){
  const {initAuthCreds,BufferJSON,proto}=baileys;
  const ser=x=>JSON.parse(JSON.stringify(x,BufferJSON.replacer));
  const de=x=>x?JSON.parse(JSON.stringify(x),BufferJSON.reviver):null;
  const read=k=>db.read(sessionId,k).then(de), write=(k,v)=>db.write(sessionId,k,ser(v)), del=k=>db.del(sessionId,k);
  const creds=(await read('creds'))||initAuthCreds();
  return {state:{creds,keys:{get:async(type,ids)=>{const out={}; await Promise.all(ids.map(async id=>{let v=await read(`${type}-${id}`); if(type==='app-state-sync-key'&&v&&proto?.Message?.AppStateSyncKeyData)v=proto.Message.AppStateSyncKeyData.fromObject(v); out[id]=v;})); return out;},set:async data=>{const jobs=[]; for(const type of Object.keys(data||{})) for(const id of Object.keys(data[type]||{})){const v=data[type][id],k=`${type}-${id}`; jobs.push(v?write(k,v):del(k));} await Promise.all(jobs);}}},saveCreds:()=>write('creds',creds)};
}
async function stop(logout=false){
  if(reconnectTimer){clearTimeout(reconnectTimer); reconnectTimer=null;}
  try{ if(sock){sock.ev.removeAllListeners(); if(logout) await sock.logout(); else sock.ws?.close?.();} }catch(e){}
  sock=null; state.ready=false; state.qr=null; state.status='WhatsApp parado';
}
async function start(clean=false){
  if(starting||sock) return; starting=true; state.status='Iniciando WhatsApp'; state.lastError=null;
  try{
    if(clean) await db.clear(sessionId);
    const baileys=require('@whiskeysockets/baileys');
    const {default:makeWASocket,DisconnectReason,fetchLatestBaileysVersion,fetchLatestWaWebVersion}=baileys;
    const auth = await authState(baileys);
    const liveVersion = await fetchLatestWaWebVersion({ timeout: 6000 });
    const ver = liveVersion.isLatest ? liveVersion : await fetchLatestBaileysVersion({ timeout: 6000 });
    sock=makeWASocket({version:ver.version,auth:auth.state,printQRInTerminal:false,browser:['Kemily & Pedro','Chrome','2.0.0'],syncFullHistory:false,markOnlineOnConnect:false,generateHighQualityLinkPreview:false,defaultQueryTimeoutMs:120000,connectTimeoutMs:120000});
    sock.ev.on('creds.update',auth.saveCreds);
    sock.ev.on('messages.upsert', event => {
      receiveContacts(event, baileys.normalizeMessageContent).catch(error => {
        console.warn('Não foi possível registrar os contatos compartilhados:', error.message);
      });
    });
    sock.ev.on('messages.update', async updates => {
      for (const item of updates || []) {
        const id = item?.key?.id;
        const code = Number(item?.update?.status || 0);
        const status = code >= 5 ? 'read' : code >= 4 ? 'delivered' : code >= 2 ? 'sent' : null;
        if (id && status) await db.updateDispatchStatus(id, status);
      }
    });

    sock.ev.on('connection.update',async u=>{
      if(u.qr){state.qr=await qrcode.toDataURL(u.qr,{margin:1,scale:8}); state.lastQrAt=new Date().toISOString(); state.status='Aguardando leitura do QR Code'; state.ready=false;}
      if(u.connection==='connecting') state.status=state.qr?'Aguardando leitura do QR Code':'Conectando ao WhatsApp';
      if(u.connection==='open'){state.ready=true; state.qr=null; state.status='Conectado via Baileys'; state.connectedAt=new Date().toISOString(); state.lastError=null; state.phone=String(sock.user?.id||'').split(':')[0].split('@')[0]||null;}
      if(u.connection==='close'){
        state.ready=false; const reason=u.lastDisconnect?.error?new Boom(u.lastDisconnect.error)?.output?.statusCode:undefined; const reconnect=reason!==DisconnectReason.loggedOut;
        state.lastError=u.lastDisconnect?.error?.message||null; state.status=reconnect?'Conexão caiu, reconectando':'WhatsApp desconectado'; sock=null;
        if(reconnect){reconnectTimer=setTimeout(()=>start(false).catch(()=>{}),5000);}
      }
    });
  }catch(e){sock=null; state.ready=false; state.status='Erro ao iniciar WhatsApp'; state.lastError=e.message; throw e;} finally{starting=false;}
}
async function sendText(phone, text) {
  return sendToRecipient(phone, { text: String(text || '') });
}
async function sendImage(phone, url, caption = '') {
  return sendToRecipient(phone, { image: { url: String(url) }, caption: String(caption || '') });
}
function getState(){return {...state,starting,engine:'baileys',authStore:'PostgreSQL',sessionId};}
async function listGroups() {
  if (!sock || !state.ready) throw new Error('Conecte o WhatsApp antes de escolher o grupo.');
  const groups = await sock.groupFetchAllParticipating();
  return Object.values(groups).map(group => ({ id: group.id, name: group.subject || 'Grupo sem nome',
    participants: group.participants?.length || 0 })).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}
module.exports={start,stop,sendText,sendImage,getState,listGroups,clear:()=>db.clear(sessionId)};
