import { LiveKitRooms as Rooms, roomNameFor, bridgeIdentityFor, type LiveKitProject } from '../voice/room.js';
export interface PreparedRoom {roomName:string;bridgeIdentity:string;agentIdentity:string;livekitUrl:string;participantToken:string;agentToken:string;expiresAt:number;}
export interface MediaRooms {create(input:{callId:string;expiresAt:number;serverNow?:()=>number}):Promise<PreparedRoom>;delete(roomName:string):Promise<void>;}
export const identities=(id:string)=>({roomName:roomNameFor(id),bridgeIdentity:bridgeIdentityFor(id)});
export class LiveKitRooms implements MediaRooms {
 private readonly rooms:Rooms;
 constructor(project:LiveKitProject){this.rooms=new Rooms(project);}
 async create(input:{callId:string;expiresAt:number;serverNow?:()=>number}):Promise<PreparedRoom>{
  const roomName=await this.rooms.createRoom(input.callId,input.expiresAt,input.serverNow);
  const [bridge,agent]=await Promise.all([this.rooms.bridgeGrant(roomName,input.callId,input.expiresAt),this.rooms.agentGrant(roomName,input.expiresAt)]);
  return {roomName,bridgeIdentity:bridge.identity,agentIdentity:agent.identity,livekitUrl:this.rooms.livekitUrl,participantToken:bridge.token,agentToken:agent.token,expiresAt:Math.min(bridge.expiresAt,agent.expiresAt)};
 }
 delete(name:string){return this.rooms.deleteRoom(name);}
}
