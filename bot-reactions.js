'use strict';

// Public outcomes only; one shared room budget prevents a chorus of bot taunts.
function react(room,state,now,ledCard=-1){
  if(state.phase!=='playing'||state.tricks>=12)return;
  const previous=room.botReaction||{},sameRound=previous.round===state.round;
  if(now-(previous.at??-Infinity)<45000||(sameRound&&previous.count>=2))return;
  const bots=(room.botSeats||[]).filter(seat=>!room.players.some(p=>p.index===seat));
  if(!bots.length)return;
  const trick=state.last_trick||[],ace=trick.indexOf(12),queen=trick.indexOf(10);
  let sender=-1,target=-1,text='';
  if(state.round>1&&ace>=0&&queen>=0&&bots.includes(ace)){
    sender=ace;target=queen;text=`🥊 ${target}`;
  }else if(state.round>1&&state.bids[state.lead]===0&&state.taken[state.lead]===1){
    target=state.lead;sender=bots.find(seat=>seat!==target)??-1;text='😏';
  }else if(state.round>1&&state.lead!==state.king&&state.bids[state.king]>0&&
    state.taken[state.king]+13-state.tricks===state.bids[state.king]-1){
    target=state.king;sender=bots.find(seat=>seat!==target)??-1;text=`💥 ${target}`;
  }else if(state.round>1&&bots.includes(state.lead)&&state.bids[state.lead]>=2&&state.taken[state.lead]===state.bids[state.lead]){
    sender=state.lead;text='👏';
  }else if(bots.includes(state.lead)&&state.tricks>=2&&state.tricks%4===2){
    sender=bots.find(seat=>seat!==state.lead)??-1;target=state.lead;
    const wonByRuff=ledCard>=13&&trick[target]>=0&&trick[target]<13;
    if(previous.sender===target&&sameRound)text='ردّيتها يا '+state.names[target]+'!';
    else if(wonByRuff)text='قصّة حلوة يا '+state.names[target]+'!';
    else text='لمّة حلوة يا '+state.names[target]+'!';
  }
  if(sender<0||target===sender)return;
  if(target>=0&&previous.target===target&&now-(previous.targetAt??-Infinity)<90000)return;
  room.botReaction={sender,round:state.round,count:(sameRound?previous.count:0)+1,at:now,
    target:target>=0?target:(previous.target??-1),targetAt:target>=0?now:(previous.targetAt??0)};
  room.chat=[...(room.chat||[]),{id:`bot-${state.round}-${state.tricks}`,uid:`bot:${sender}`,
    bot:true,seat:sender,name:state.names[sender],text,at:now,round:state.round,phase:state.phase}].slice(-12);
}
module.exports={react};
