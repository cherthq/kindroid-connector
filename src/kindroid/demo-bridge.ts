import type {TurnService} from './turns.js';
import type {DirectDemoTransport} from './direct-demo.js';

/** The call and message workers need only these methods, not app registration/auth. */
export type ConversationTransport=Pick<TurnService,'stream'|'streamMessage'|'messageResult'|'cancelCall'>;

/** Select by the configured binding identity, never by an incoming client flag or Kin ID.
 * Authorization, genuine Chert call admission, and delivery stay with the caller.
 * All demo entry points must use this same DirectDemoTransport and binding ID.
 */
export class DemoTransportBridge implements ConversationTransport {
 constructor(private readonly apps:ConversationTransport,private readonly demo:DirectDemoTransport){}
 stream:ConversationTransport['stream']=(bindingId,callId,text,voice,signal)=>this.forBinding(bindingId).stream(bindingId,callId,text,voice,signal);
 streamMessage:ConversationTransport['streamMessage']=(bindingId,messageId,text,signal)=>this.forBinding(bindingId).streamMessage(bindingId,messageId,text,signal);
 messageResult:ConversationTransport['messageResult']=(bindingId,messageId)=>this.forBinding(bindingId).messageResult(bindingId,messageId);
 async cancelCall(callId:string){await Promise.all([this.apps.cancelCall(callId),this.demo.cancelCall(callId)]);}
 private forBinding(bindingId:string):ConversationTransport{return this.demo.handles(bindingId)?this.demo:this.apps;}
}
