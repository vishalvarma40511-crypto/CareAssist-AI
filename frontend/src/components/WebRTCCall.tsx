import React, { useEffect, useRef, useState } from 'react';
import { Socket } from 'socket.io-client';
import {
  Mic,
  MicOff,
  Video,
  VideoOff,
  PhoneOff,
  RefreshCw,
  ExternalLink,
  AlertCircle,
  Loader2,
  User,
} from 'lucide-react';

interface WebRTCCallProps {
  socket: Socket | null;
  roomJoined: boolean;
  appointmentId: string;
  jitsiRoom: string;
  userName: string;
  otherName: string;
  voiceOnly?: boolean;
  onEnd: () => void;
}

type CallState = 'requesting_media' | 'waiting' | 'connecting' | 'connected' | 'media_error';

const ICE_SERVERS: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
};

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const WebRTCCall: React.FC<WebRTCCallProps> = ({
  socket,
  roomJoined,
  appointmentId,
  jitsiRoom,
  userName,
  otherName,
  voiceOnly = false,
  onEnd,
}) => {
  const [callState, setCallState] = useState<CallState>('requesting_media');
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [cameraFallbackNotice, setCameraFallbackNotice] = useState<string | null>(null);
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(!voiceOnly);
  const [hasVideoTrack, setHasVideoTrack] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteHasVideo, setRemoteHasVideo] = useState(false);
  const [remoteName, setRemoteName] = useState(otherName);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [mediaRetryCount, setMediaRetryCount] = useState(0);

  const localStreamRef = useRef<MediaStream | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const activePeerIdRef = useRef<string | null>(null);
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const makingOfferRef = useRef(false);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  const onEndRef = useRef(onEnd);
  const otherNameRef = useRef(otherName);

  useEffect(() => {
    onEndRef.current = onEnd;
  }, [onEnd]);

  useEffect(() => {
    otherNameRef.current = otherName;
  }, [otherName]);

  // 1. Acquire local microphone (and camera for video calls)
  useEffect(() => {
    let cancelled = false;

    const stopExistingLocalStream = () => {
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((track) => track.stop());
        localStreamRef.current = null;
      }
      setLocalStream(null);
    };

    const initMedia = async () => {
      setCallState('requesting_media');
      setMediaError(null);
      setCameraFallbackNotice(null);

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCallState('media_error');
        setMediaError('Camera and microphone access require HTTPS or a supported browser.');
        return;
      }

      try {
        let stream: MediaStream;
        let usingAudioOnly = voiceOnly;

        if (voiceOnly) {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } else {
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: true,
              video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
            });
          } catch {
            // Fall back to audio-only if camera is busy, missing, or blocked
            stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
            usingAudioOnly = true;
            if (!cancelled) {
              setCameraFallbackNotice('Camera unavailable — continuing with voice audio.');
            }
          }
        }

        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }

        stopExistingLocalStream();
        localStreamRef.current = stream;
        const videoTracks = stream.getVideoTracks();
        const audioTracks = stream.getAudioTracks();
        const hasCam = !usingAudioOnly && videoTracks.length > 0;

        setLocalStream(stream);
        setHasVideoTrack(hasCam);
        setVideoEnabled(hasCam && (videoTracks[0]?.enabled ?? true));
        setAudioEnabled(audioTracks.length === 0 ? false : (audioTracks[0]?.enabled ?? true));
        setCallState('waiting');
      } catch (err) {
        if (cancelled) return;
        const message =
          err instanceof Error && err.name === 'NotAllowedError'
            ? 'Microphone/camera permission was denied. Please allow access in your browser address bar and retry.'
            : 'Could not access your microphone or camera. Check device connections or permissions.';
        setMediaError(message);
        setCallState('media_error');
      }
    };

    initMedia();

    return () => {
      cancelled = true;
      stopExistingLocalStream();
    };
  }, [voiceOnly, mediaRetryCount]);

  // 2. Bind streams to DOM elements whenever layout/refs update
  useEffect(() => {
    if (localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
      localVideoRef.current.play().catch(() => {});
    }
  }, [localStream, hasVideoTrack, videoEnabled, callState]);

  useEffect(() => {
    if (remoteVideoRef.current && remoteStream) {
      remoteVideoRef.current.srcObject = remoteStream;
      remoteVideoRef.current.play().catch(() => {});
    }
    if (remoteAudioRef.current && remoteStream) {
      remoteAudioRef.current.srcObject = remoteStream;
      remoteAudioRef.current.play().catch(() => {});
    }
  }, [remoteStream, remoteHasVideo, callState]);

  // 3. Call timer while connected
  useEffect(() => {
    if (callState !== 'connected') return;
    const timer = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [callState]);

  // 4. WebRTC peer signaling over existing Socket.IO consultation connection
  useEffect(() => {
    if (!socket || !roomJoined || !localStream) return;

    const closePeerConnection = () => {
      if (pcRef.current) {
        pcRef.current.ontrack = null;
        pcRef.current.onicecandidate = null;
        pcRef.current.onconnectionstatechange = null;
        pcRef.current.close();
        pcRef.current = null;
      }
      activePeerIdRef.current = null;
      pendingCandidatesRef.current = [];
      setRemoteStream(null);
      setRemoteHasVideo(false);
    };

    const createPeerConnection = (peerId: string): RTCPeerConnection => {
      closePeerConnection();

      const pc = new RTCPeerConnection(ICE_SERVERS);
      pcRef.current = pc;
      activePeerIdRef.current = peerId;

      if (localStreamRef.current) {
        for (const track of localStreamRef.current.getTracks()) {
          pc.addTrack(track, localStreamRef.current);
        }
      }

      const fallbackStream = new MediaStream();

      pc.ontrack = (event) => {
        const incoming = event.streams && event.streams[0] ? event.streams[0] : fallbackStream;
        if (incoming === fallbackStream) {
          fallbackStream.addTrack(event.track);
        }

        const updateRemoteVideoState = () => {
          const hasLiveVideo = incoming
            .getVideoTracks()
            .some((t) => t.readyState === 'live' && !t.muted);
          setRemoteHasVideo(hasLiveVideo || incoming.getVideoTracks().length > 0);
        };

        updateRemoteVideoState();
        incoming.onaddtrack = updateRemoteVideoState;
        event.track.onmute = () => {
          if (event.track.kind === 'video') setRemoteHasVideo(false);
        };
        event.track.onunmute = () => {
          if (event.track.kind === 'video') setRemoteHasVideo(true);
        };

        setRemoteStream(incoming);
        setCallState('connected');
      };

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          socket.emit('webrtc_ice_candidate', {
            appointmentId,
            targetPeerId: peerId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState;
        if (state === 'connected') {
          setCallState('connected');
        } else if (state === 'disconnected' || state === 'failed') {
          setCallState('connecting');
        } else if (state === 'closed') {
          setCallState('waiting');
        }
      };

      return pc;
    };

    const flushPendingCandidates = async (pc: RTCPeerConnection) => {
      if (pendingCandidatesRef.current.length === 0) return;
      const queued = [...pendingCandidatesRef.current];
      pendingCandidatesRef.current = [];
      for (const candidate of queued) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
      }
    };

    const handlePeerJoined = async ({
      peerId,
      userName: peerName,
    }: {
      peerId: string;
      userName?: string;
    }) => {
      if (peerName) setRemoteName(peerName);
      else setRemoteName(otherNameRef.current);

      if (
        activePeerIdRef.current === peerId &&
        pcRef.current &&
        pcRef.current.connectionState === 'connected'
      ) {
        return;
      }

      setElapsedSeconds(0);
      setCallState('connecting');
      const pc = createPeerConnection(peerId);

      // Deterministic tie-breaker so only one peer creates the offer
      const isInitiator = (socket.id || '') > peerId;
      if (isInitiator) {
        try {
          makingOfferRef.current = true;
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          socket.emit('webrtc_offer', {
            appointmentId,
            targetPeerId: peerId,
            sdp: pc.localDescription,
          });
        } catch (err) {
          console.error('[WebRTC] Failed to create offer:', err);
        } finally {
          makingOfferRef.current = false;
        }
      }
    };

    const handleOffer = async ({
      fromPeerId,
      userName: peerName,
      sdp,
    }: {
      fromPeerId: string;
      userName?: string;
      sdp: RTCSessionDescriptionInit;
    }) => {
      if (peerName) setRemoteName(peerName);
      setCallState('connecting');

      if (!pcRef.current || activePeerIdRef.current !== fromPeerId) {
        createPeerConnection(fromPeerId);
      }

      const pc = pcRef.current;
      if (!pc) return;

      const isPolite = (socket.id || '') < fromPeerId;
      const offerCollision = makingOfferRef.current || pc.signalingState !== 'stable';
      if (offerCollision) {
        if (!isPolite) return;
        await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
      }

      await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      await flushPendingCandidates(pc);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('webrtc_answer', {
        appointmentId,
        targetPeerId: fromPeerId,
        sdp: pc.localDescription,
      });
    };

    const handleAnswer = async ({
      fromPeerId,
      sdp,
    }: {
      fromPeerId: string;
      sdp: RTCSessionDescriptionInit;
    }) => {
      const pc = pcRef.current;
      if (!pc || activePeerIdRef.current !== fromPeerId) return;
      if (pc.signalingState === 'have-local-offer') {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await flushPendingCandidates(pc);
      }
    };

    const handleIceCandidate = async ({
      candidate,
    }: {
      fromPeerId: string;
      candidate: RTCIceCandidateInit;
    }) => {
      if (!candidate) return;
      const pc = pcRef.current;
      if (!pc || !pc.remoteDescription) {
        pendingCandidatesRef.current.push(candidate);
        return;
      }
      await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
    };

    const handlePeerLeft = ({ peerId }: { peerId: string }) => {
      if (!activePeerIdRef.current || activePeerIdRef.current === peerId) {
        closePeerConnection();
        setElapsedSeconds(0);
        setCallState('waiting');
      }
    };

    socket.on('webrtc_peer_joined', handlePeerJoined);
    socket.on('webrtc_offer', handleOffer);
    socket.on('webrtc_answer', handleAnswer);
    socket.on('webrtc_ice_candidate', handleIceCandidate);
    socket.on('webrtc_peer_left', handlePeerLeft);

    socket.emit('webrtc_join_call', {
      appointmentId,
      voiceOnly: voiceOnly || !hasVideoTrack,
    });

    return () => {
      socket.off('webrtc_peer_joined', handlePeerJoined);
      socket.off('webrtc_offer', handleOffer);
      socket.off('webrtc_answer', handleAnswer);
      socket.off('webrtc_ice_candidate', handleIceCandidate);
      socket.off('webrtc_peer_left', handlePeerLeft);
      socket.emit('webrtc_leave_call', { appointmentId });
      closePeerConnection();
    };
  }, [socket, roomJoined, localStream, appointmentId, voiceOnly, hasVideoTrack]);

  const toggleAudio = () => {
    const stream = localStreamRef.current;
    if (!stream) return;
    const next = !audioEnabled;
    stream.getAudioTracks().forEach((track) => {
      track.enabled = next;
    });
    setAudioEnabled(next);
  };

  const toggleVideo = () => {
    const stream = localStreamRef.current;
    if (!stream || !hasVideoTrack) return;
    const next = !videoEnabled;
    stream.getVideoTracks().forEach((track) => {
      track.enabled = next;
    });
    setVideoEnabled(next);
  };

  const handleEndCall = () => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    if (socket) {
      socket.emit('webrtc_leave_call', { appointmentId });
    }
    onEndRef.current();
  };

  const jitsiFallbackUrl = `https://meet.jit.si/${encodeURIComponent(jitsiRoom)}`;

  const statusText = (() => {
    if (!roomJoined && callState !== 'media_error') return 'Connecting to consultation room...';
    switch (callState) {
      case 'requesting_media':
        return 'Accessing microphone & camera...';
      case 'waiting':
        return `Waiting for ${remoteName} to join the call...`;
      case 'connecting':
        return `Connecting media with ${remoteName}...`;
      case 'connected':
        return `${remoteName} • ${formatDuration(elapsedSeconds)}`;
      case 'media_error':
        return 'Device access needed';
    }
  })();

  return (
    <div className="relative w-full h-full min-h-[420px] bg-slate-950 rounded-xl overflow-hidden flex flex-col justify-between select-none">
      {/* Hidden audio element ensures remote voice always plays cleanly without double playback */}
      <audio ref={remoteAudioRef} autoPlay playsInline />

      {/* Top status bar */}
      <div className="relative z-10 flex items-center justify-between gap-3 px-4 py-3 bg-gradient-to-b from-slate-900/90 to-transparent">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              callState === 'connected'
                ? 'bg-emerald-400'
                : callState === 'media_error'
                  ? 'bg-rose-400'
                  : 'bg-amber-400 animate-pulse'
            }`}
          />
          <span className="text-sm font-medium text-white truncate">{statusText}</span>
        </div>

        <a
          href={jitsiFallbackUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-slate-700 transition-colors shrink-0"
        >
          <ExternalLink size={13} />
          Open Jitsi in New Tab
        </a>
      </div>

      {/* Camera fallback notice */}
      {cameraFallbackNotice && (
        <div className="relative z-10 mx-4 px-3 py-2 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs text-center">
          {cameraFallbackNotice}
        </div>
      )}

      {/* Main media stage */}
      <div className="relative flex-1 flex items-center justify-center p-4 overflow-hidden">
        {callState === 'media_error' ? (
          <div className="max-w-md text-center flex flex-col items-center gap-4 p-6 rounded-2xl bg-slate-900 border border-slate-800">
            <div className="w-14 h-14 rounded-full bg-rose-500/15 flex items-center justify-center text-rose-400">
              <AlertCircle size={28} />
            </div>
            <div>
              <h3 className="text-white font-semibold text-base">Microphone / Camera Blocked</h3>
              <p className="text-slate-400 text-sm mt-1">{mediaError}</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <button
                onClick={() => setMediaRetryCount((c) => c + 1)}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition-colors"
              >
                <RefreshCw size={15} />
                Retry Access
              </button>
              <a
                href={jitsiFallbackUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-medium border border-slate-700 transition-colors"
              >
                <ExternalLink size={15} />
                Open External Jitsi
              </a>
            </div>
          </div>
        ) : (
          <>
            {/* Remote video (kept muted; audio plays from remoteAudioRef) */}
            <video
              ref={remoteVideoRef}
              autoPlay
              playsInline
              muted
              className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-200 ${
                callState === 'connected' && remoteHasVideo && !voiceOnly ? 'opacity-100' : 'opacity-0 pointer-events-none'
              }`}
            />

            {/* Avatar / waiting / voice-only overlay when remote video isn't shown */}
            {(callState !== 'connected' || !remoteHasVideo || voiceOnly) && (
              <div className="relative z-0 flex flex-col items-center justify-center text-center gap-3">
                <div className="w-24 h-24 rounded-full bg-indigo-600/20 border border-indigo-500/40 flex items-center justify-center text-indigo-300">
                  {callState === 'requesting_media' || callState === 'connecting' ? (
                    <Loader2 size={36} className="animate-spin text-indigo-400" />
                  ) : (
                    <User size={40} />
                  )}
                </div>
                <div>
                  <p className="text-white font-semibold text-lg">{remoteName}</p>
                  <p className="text-slate-400 text-sm mt-0.5">
                    {callState === 'connected'
                      ? voiceOnly
                        ? `Voice Consultation • ${formatDuration(elapsedSeconds)}`
                        : `Connected (audio only) • ${formatDuration(elapsedSeconds)}`
                      : callState === 'requesting_media'
                        ? 'Preparing audio/video devices...'
                        : callState === 'connecting'
                          ? 'Establishing encrypted peer-to-peer connection...'
                          : `Share this appointment time — ${remoteName} will appear once they join`}
                  </p>
                </div>
              </div>
            )}

            {/* Self picture-in-picture preview */}
            {hasVideoTrack && videoEnabled && !voiceOnly && (
              <div className="absolute bottom-4 right-4 z-10 w-36 sm:w-44 aspect-video rounded-xl overflow-hidden border-2 border-slate-700 bg-slate-900 shadow-2xl">
                <video
                  ref={localVideoRef}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-cover scale-x-[-1]"
                />
                <span className="absolute bottom-1.5 left-2 px-1.5 py-0.5 rounded bg-slate-950/75 text-[10px] text-slate-200">
                  {userName} (You)
                </span>
              </div>
            )}
          </>
        )}
      </div>

      {/* Bottom call controls */}
      <div className="relative z-10 flex items-center justify-center gap-3 px-4 py-4 bg-gradient-to-t from-slate-900/95 via-slate-900/80 to-transparent">
        <button
          onClick={toggleAudio}
          disabled={!localStream}
          title={audioEnabled ? 'Mute Microphone' : 'Unmute Microphone'}
          className={`flex items-center gap-2 px-4 py-3 rounded-2xl text-sm font-medium transition-colors disabled:opacity-40 ${
            audioEnabled
              ? 'bg-slate-800 hover:bg-slate-700 text-white'
              : 'bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/40'
          }`}
        >
          {audioEnabled ? <Mic size={18} /> : <MicOff size={18} />}
          <span className="hidden sm:inline">{audioEnabled ? 'Mute' : 'Unmute'}</span>
        </button>

        {!voiceOnly && (
          <button
            onClick={toggleVideo}
            disabled={!localStream || !hasVideoTrack}
            title={!hasVideoTrack ? 'Camera unavailable' : videoEnabled ? 'Turn Camera Off' : 'Turn Camera On'}
            className={`flex items-center gap-2 px-4 py-3 rounded-2xl text-sm font-medium transition-colors disabled:opacity-40 ${
              videoEnabled && hasVideoTrack
                ? 'bg-slate-800 hover:bg-slate-700 text-white'
                : 'bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/40'
            }`}
          >
            {videoEnabled && hasVideoTrack ? <Video size={18} /> : <VideoOff size={18} />}
            <span className="hidden sm:inline">{videoEnabled && hasVideoTrack ? 'Camera On' : 'Camera Off'}</span>
          </button>
        )}

        <button
          onClick={handleEndCall}
          className="flex items-center gap-2 px-5 py-3 rounded-2xl bg-rose-600 hover:bg-rose-500 text-white text-sm font-semibold shadow-lg shadow-rose-950/50 transition-colors"
        >
          <PhoneOff size={18} />
          End Call
        </button>
      </div>
    </div>
  );
};

export default WebRTCCall;
