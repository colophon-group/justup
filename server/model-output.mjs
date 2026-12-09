// Model output checks shared by every model workload: the full local schema
// validation, the copy of a schema a provider's constrained decoding accepts,
// and enum casing repair. Read before adding a schema keyword.
const plain=(v)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;

// This intentionally implements only the schema vocabulary in our two checked-in
// schemas. Unknown schema keywords fail closed rather than silently weakening it.
export function validateModelData(value,schema,maxBytes=65_536) {
  const issues=[];
  let encoded;
  try { encoded=JSON.stringify(value); } catch { return [{path:'$',code:'invalid_json'}]; }
  if(typeof encoded!=='string'||Buffer.byteLength(encoded)>maxBytes) return [{path:'$',code:'output_limit'}];
  const root=schema;
  function visit(v,s,path,depth=0) {
    if(depth>32) { issues.push({path,code:'depth_limit'}); return; }
    const allowed=new Set(['$schema','$defs','$ref','type','enum','const','properties','required','additionalProperties','items','minItems','maxItems','uniqueItems','minLength','maxLength','pattern','minimum','maximum','anyOf','description','title']);
    if(!plain(s)||Object.keys(s).some(k=>!allowed.has(k))) throw new TypeError('Unsupported model schema.');
    if(s.$ref) { const target=s.$ref.startsWith('#/')?s.$ref.slice(2).split('/').reduce((a,k)=>a?.[k],root):null; if(!target) throw new TypeError('Invalid local schema reference.'); return visit(v,target,path,depth+1); }
    if(s.anyOf) {
      const good=s.anyOf.some(branch=>{const n=issues.length;visit(v,branch,path,depth+1);const ok=n===issues.length;issues.length=n;return ok;});
      if(!good) issues.push({path,code:'invalid_union'});return;
    }
    const types=Array.isArray(s.type)?s.type:[s.type];
    const actual=v===null?'null':Array.isArray(v)?'array':Number.isInteger(v)?'integer':typeof v;
    if(s.type&&!types.includes(actual)&&!(actual==='integer'&&types.includes('number'))||actual==='object'&&!plain(v)) { issues.push({path,code:'invalid_type'});return; }
    if(s.enum&&!s.enum.includes(v)||Object.hasOwn(s,'const')&&s.const!==v) issues.push({path,code:'invalid_value'});
    if(typeof v==='string'&&(v.length<(s.minLength??0)||s.minLength>0&&!v.trim()||v.length>(s.maxLength??Infinity)||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)||s.pattern&&!new RegExp(s.pattern,'u').test(v))) issues.push({path,code:'invalid_string'});
    if(typeof v==='number'&&(!Number.isFinite(v)||v<(s.minimum??-Infinity)||v>(s.maximum??Infinity))) issues.push({path,code:'invalid_number'});
    if(Array.isArray(v)) {
      if(v.length<(s.minItems??0)||v.length>(s.maxItems??Infinity)||s.uniqueItems&&new Set(v.map(x=>JSON.stringify(x))).size!==v.length) issues.push({path,code:'invalid_array'});
      if(s.items) v.forEach((item,i)=>visit(item,s.items,`${path}[${i}]`,depth+1));
    }
    if(plain(v)) {
      for(const k of s.required??[]) if(!Object.hasOwn(v,k)) issues.push({path:`${path}.${k}`,code:'required'});
      for(const k of Object.keys(v)) { if(s.properties?.[k]) visit(v[k],s.properties[k],`${path}.${k}`,depth+1);else if(s.additionalProperties===false) issues.push({path:`${path}.${k}`,code:'unknown_field'}); }
    }
  }
  visit(value,schema,'$');return issues;
}

// Constrained decoding accepts only part of JSON Schema: no length, count,
// numeric-range, uniqueness or pattern limits, and minItems of 0 or 1. The
// provider receives this copy; validateModelData still checks the full schema.
const DECODER_DROPPED=new Set(['$schema','minLength','maxLength','maxItems','uniqueItems','minimum','maximum','pattern']);
export function decoderSchema(schema) {
  const strip=(node)=>{
    if(Array.isArray(node))return node.map(strip);
    if(!plain(node))return node;
    const copy={};
    for(const [key,value] of Object.entries(node)) {
      if(DECODER_DROPPED.has(key)||key==='minItems'&&value>1)continue;
      copy[key]=key==='properties'||key==='$defs'?Object.fromEntries(Object.entries(value).map(([name,child])=>[name,strip(child)])):key==='enum'||key==='const'||key==='required'?value:strip(value);
    }
    if(copy.minItems>1)copy.minItems=1;
    return copy;
  };
  return strip(schema);
}

// Casing of enum values is not guaranteed by the provider. A string that
// matches exactly one enum value case-insensitively is replaced by that value;
// everything else is left for validateModelData to judge.
export function canonicalEnums(value,schema) {
  const root=schema;
  const resolve=(s)=>s?.$ref?.startsWith('#/')?s.$ref.slice(2).split('/').reduce((a,k)=>a?.[k],root):s;
  const visit=(v,s,depth=0)=>{
    s=resolve(s);
    if(!plain(s)||depth>32)return v;
    if(s.anyOf){for(const branch of s.anyOf){const b=resolve(branch);if(b?.enum&&typeof v==='string'||b?.type==='object'&&plain(v)||b?.type==='array'&&Array.isArray(v))return visit(v,b,depth+1);}return v;}
    if(typeof v==='string'&&Array.isArray(s.enum)&&!s.enum.includes(v)){
      const matches=s.enum.filter(option=>typeof option==='string'&&option.toLocaleLowerCase('en')===v.toLocaleLowerCase('en'));
      return matches.length===1?matches[0]:v;
    }
    if(Array.isArray(v)&&s.items)return v.map(item=>visit(item,s.items,depth+1));
    if(plain(v)&&s.properties)return Object.fromEntries(Object.entries(v).map(([k,item])=>[k,s.properties[k]?visit(item,s.properties[k],depth+1):item]));
    return v;
  };
  return visit(value,schema);
}
