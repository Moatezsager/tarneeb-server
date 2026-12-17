'use strict';
// Small maintainable profanity filter for chat and player names (batch 7).
// Decision (documented for the client batch): chat is masked with stars,
// never rejected, so a quick phrase or a heated word does not break the
// conversation flow and the sender sees exactly what others saw; player
// names are rejected at create/edit because a name is a persistent public
// identity. There is no room-name field: rooms show the host's player
// name, so filtering player names covers room listings too.
//
// Matching is deliberately conservative to avoid breaking innocent words:
// - EXACT entries match a whole token only (short/ambiguous roots: كس in
//   كسكسي, زب in زبدة, خول in خولة/دخول, عرص, نيك).
// - Arabic stems match as substrings because prefixes/suffixes attach
//   (الكلب، كلبك، ياكلب). Trade-off: حمار وحشي (zebra) is masked in chat;
//   masking is low-harm and names containing a stem are refused.
// - English stems match as a prefix plus a small allowed suffix set, so
//   Scunthorpe, shiitake, cocktail and pussycat pass while fucking,
//   shitty and bitchy are caught.
// Normalization folds Arabic variants (همزات/تاء مربوطة/ألف مقصورة),
// strips diacritics and tatweel, folds common leetspeak, and collapses
// letter runs of 3+ (fuuuck, كللللب) without merging ass/as. Separators
// between letters are handled by joining symbol-separated tokens
// (f.u.c.k, f-uck) and spaced single letters (f u c k, ك ل ب).
const EXACT=['كس','زب','خول','عرص','نيك','هبل','تفو',
  'kalb','himar','hmar','zib','kos','kuss','teez','tiz'];
const STEM_AR=['كلب','حمار','غبي','أحمق','حقير','وسخ','قذر','زبالة','بهيم','أهبل','مهبول',
  'شرموطة','قحبة','عاهرة','منيوك','ديوث','لوطي','مخنث','طيز','بزاز','يلعن'];
const STEM_EN=['fuck','shit','bitch','bastard','asshole','motherfucker','cunt','whore','slut',
  'nigger','nigga','faggot','pussy','cock','wanker','dumbass','jackass','idiot',
  'sharmuta','sharmouta','qahba','manyuk','manyouk','khawal','dayouth'];
const SUFFIXES=new Set(['','s','es','ing','in','er','ers','ed','y','ty','head','off','you']);

function normalize(value){
  return value
    .replace(/[ً-ٰٟـ‌‍]/g,'')
    .replace(/[أإآٱ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي')
    .replace(/ؤ/g,'و').replace(/ئ/g,'ي').replace(/ی/g,'ي').replace(/ک/g,'ك')
    .toLowerCase()
    .replace(/[!+$@0-9]+$/,'')
    .replace(/0/g,'o').replace(/1/g,'i').replace(/3/g,'e').replace(/4/g,'a')
    .replace(/5/g,'s').replace(/7/g,'t').replace(/@/g,'a').replace(/\$/g,'s').replace(/!/g,'i')
    .replace(/(.)\1{2,}/g,'$1');
}
const exact=new Set(EXACT.map(normalize));
const stemsAr=STEM_AR.map(normalize);
const stemsEn=STEM_EN.map(normalize);

function matches(normalized){
  if(!normalized)return false;
  if(exact.has(normalized))return true;
  if(stemsAr.some(stem=>normalized.includes(stem)))return true;
  return stemsEn.some(stem=>normalized.startsWith(stem)&&SUFFIXES.has(normalized.slice(stem.length)));
}

// Tokens keep their span in the original text so masking preserves the
// rest of the message (spaces, punctuation, emoji) untouched.
function tokens(text){
  const found=[];
  const pattern=/[\p{L}\p{M}\p{N}@$!+]+/gu;
  let match;
  while((match=pattern.exec(text))!==null){
    found.push({start:match.index,end:match.index+match[0].length,normalized:normalize(match[0])});
  }
  return found;
}

function maskProfanity(text){
  if(typeof text!=='string'||!text)return text;
  const found=tokens(text);
  const flagged=new Set();
  const flagRange=(from,to)=>{for(let i=from;i<=to;i++)flagged.add(i);};
  found.forEach((token,index)=>{if(matches(token.normalized))flagged.add(index);});
  // Symbol-separated groups: f.u.c.k, f-uck, يا-كلب. A whitespace break
  // ends the group, so ordinary sentences are never joined.
  for(let i=0;i<found.length;i++){
    let j=i;
    while(j+1<found.length&&!/\s/.test(text.slice(found[j].end,found[j+1].start)))j++;
    if(j>i&&matches(found.slice(i,j+1).map(t=>t.normalized).join('')))flagRange(i,j);
    i=j;
  }
  // Spaced single letters: f u c k, ك ل ب, and f uck (singles plus one
  // following token). The joined form must match on its own, so innocent
  // spaced words (a b c, I am) pass.
  for(let i=0;i<found.length;i++){
    if(found[i].normalized.length!==1)continue;
    let j=i;
    while(j+1<found.length&&found[j+1].normalized.length===1)j++;
    if(j>i&&matches(found.slice(i,j+1).map(t=>t.normalized).join('')))flagRange(i,j);
    else if(j+1<found.length&&matches(found.slice(i,j+2).map(t=>t.normalized).join('')))flagRange(i,j+1);
    i=j;
  }
  if(!flagged.size)return text;
  let out='',cursor=0;
  found.forEach((token,index)=>{
    if(!flagged.has(index))return;
    out+=text.slice(cursor,token.start)+'*'.repeat(token.end-token.start);
    cursor=token.end;
  });
  return out+text.slice(cursor);
}

const containsProfanity=text=>typeof text==='string'&&maskProfanity(text)!==text;

module.exports={maskProfanity,containsProfanity};
