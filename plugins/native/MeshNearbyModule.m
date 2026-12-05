#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(MeshNearbyModule, RCTEventEmitter)
RCT_EXTERN_METHOD(startMeshNode:(NSString *)name
                  advertise:(BOOL)advertise
                  discover:(BOOL)discover
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setActiveMeshChannel:(NSString *)channel
                  tx:(BOOL)tx
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setWebRtcCapture:(BOOL)on
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setMeshRxFilter:(NSArray *)listen
                  wan:(NSArray *)wan
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(sendControlMessage:(NSString *)json
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setWanBridge:(BOOL)local
                  mesh:(NSArray *)mesh
                  muteWan:(BOOL)muteWan
                  noWan:(BOOL)noWan
                  flood:(BOOL)flood
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setMeshPins:(NSArray *)entries
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(injectWanVoice:(NSString *)data
                  channel:(NSString *)channel
                  play:(BOOL)play
                  flood:(BOOL)flood)
RCT_EXTERN_METHOD(getMeshStats:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(startLoopbackTest:(BOOL)enable
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopMeshNode:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
@end
