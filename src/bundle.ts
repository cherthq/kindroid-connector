import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isIP} from 'node:net';
import type {Binding} from './models.js';
const exec=promisify(execFile);
/** Bundle contains code and public pairing configuration; never an account key or Chert grant. */
export async function appBundle(binding:Binding,origin:string):Promise<{filename:string;bytes:Uint8Array}>{
 if(!binding.kinId||!binding.pairing)throw new Error('pairing_required');
 const url=new URL(origin);if(url.protocol!=='https:'||url.origin!==origin||url.username||url.password||url.port||isIP(url.hostname)||url.hostname.endsWith('.localhost')||url.hostname.endsWith('.local')||!url.hostname.includes('.'))throw new Error('public_https_required');
 const dir=await mkdtemp(join(tmpdir(),'kindroid-bundle-'));
 try{
  const source=resolve('app');
  for(const name of ['main.mjs','runtime.mjs','protocol.mjs','stream.mjs','package.json','package-lock.json'])await writeFile(join(dir,name),await readFile(join(source,name)),{mode:0o600});
  await mkdir(join(dir,'screen'));await writeFile(join(dir,'screen/index.html'),await readFile(join(source,'calling-screen/index.html')),{mode:0o600});
  await writeFile(join(dir,'config.json'),JSON.stringify({connectorOrigin:origin,bindingId:binding.id,kinId:binding.kinId,verificationKey:binding.pairing.publicKey}),{mode:0o600});
  const manifest={kin:1,name:'Chert FaceTime Audio',purpose:'Talk with your paired Kin on your Chert audio line. Optional callbacks ring only your verified phone. Native voice uses audio credits.',
   triggers:[{on:'inbound',via:'webhook',id:'turns'}],run:{entry:'node main.mjs',timeout:'2m'},screens:[{slot:'panel',entry:'screen/index.html',title:'Chert calling'}],
   actions:[{name:'pair',description:'Pair this app with the selected Chert connection.',input:{type:'object',properties:{},additionalProperties:false},by:['user']},
    {name:'call_my_person',description:'Request one FaceTime Audio call to your person when they have enabled callbacks. Never retry a missed or declined call.',input:{type:'object',properties:{},additionalProperties:false},by:['user','kin']},
    {name:'preview_native_voice',description:'Generate a fixed native Kin voice sample using audio credits, without sending a chat message.',input:{type:'object',properties:{},additionalProperties:false},by:['user']}],
   grants:[`net:${url.hostname}`,`secret:chert@${url.hostname}`,'net:api.kindroid.ai','secret:kindroid@api.kindroid.ai','kin:voice','inbound:turns']};
  await writeFile(join(dir,'kin.json'),JSON.stringify(manifest,null,2),{mode:0o600});
  await writeFile(join(dir,'INSTALL.md'),'Private app: install with the official Kindroid Apps coding tool. Enter your Kindroid API key only in Kindroid’s api.kindroid.ai service-token field. Enter the separate pairing token in the Chert field. Attach only your chosen Kin. Open the app panel and Pair. Never share your bundle or keys.\n');
  const {stdout}=await exec('tar',['-czf','-','-C',dir,'.'],{encoding:'buffer',maxBuffer:2*1024*1024});return {filename:'chert-kindroid-app.tar.gz',bytes:stdout};
 }finally{await rm(dir,{recursive:true,force:true});}
}
