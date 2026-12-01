import React, { useEffect, useRef, useState } from "react";
import { Clipboard, FlatList, Platform, SafeAreaView, StatusBar, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { registerGlobals } from "@livekit/react-native";
import { LogEntry, meshLogger } from "./src/mesh/meshDebugLogger";
import { useMeshRelay } from "./src/mesh/useMeshRelay";

registerGlobals();

export default function App() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [isMicLive, setIsMicLive] = useState(false);
  const username = useRef(`User_${Math.floor(Math.random() * 899 + 100)}`).current;
  const {
    meshState, toggleGateway, toggleOfflineP2p, forceMeshOff,
    setAutoMode, toggleLoopback, loopback, txCount, rxCount,
  } = useMeshRelay("", username, "CH_DEBUG", isMicLive, true);

  useEffect(() => {
    meshLogger.info("App", `UI mounted on ${Platform.OS}. Target: ${meshState.activeMode}`);
    const unsubscribe = meshLogger.subscribe((newLogs) => setLogs(newLogs));
    return () => unsubscribe();
  }, []);

  const handleCopyLogs = () => { Clipboard.setString(meshLogger.exportText()); meshLogger.info("App", `Copied ${logs.length} logs`); };
  const handleClearLogs = () => { meshLogger.clear(); };

  const renderLogItem = ({ item }: { item: LogEntry }) => {
    let color = "#d4d4d4";
    if (item.level === "ERR") color = "#ff6b6b";
    else if (item.level === "BLE") color = "#4da6ff";
    else if (item.level === "PKT") color = "#51cf66";
    else if (item.level === "WARN") color = "#fcc419";

    return (
      <View style={styles.logRow}>
        <Text style={styles.logTime}>{item.timestamp}</Text>
        <Text style={[styles.logTag, { color }]}>[{item.level}] [{item.tag}]</Text>
        <Text style={[styles.logMsg, { color }]}>{item.message}</Text>
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" />

      <View style={styles.header}>
        <Text style={styles.headerTitle}>MESH P2P DIAGNOSTICS ({Platform.OS.toUpperCase()})</Text>
        <Text style={styles.subText}>Device ID: {username} | Mode: {meshState.manualOverride.toUpperCase()}</Text>
        <View style={styles.statusRow}>
          <Text style={styles.statusBadge}>Role: <Text style={styles.bold}>{meshState.activeMode}</Text></Text>
          <Text style={styles.statusBadge}>Peers: <Text style={styles.bold}>{meshState.peers.length}</Text></Text>
          <Text style={styles.statusBadge}>TX: <Text style={styles.bold}>{txCount}</Text> | RX: <Text style={styles.bold}>{rxCount}</Text></Text>
        </View>
        <Text style={styles.statusDetail} numberOfLines={1}>{meshState.statusText}</Text>
      </View>

      <View style={styles.controlBar}>
        <View style={styles.btnRow}>
          <TouchableOpacity style={[styles.btn, meshState.manualOverride === "gateway" && styles.btnActive]} onPress={toggleGateway}>
            <Text style={styles.btnText}>Force GW</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.btn, meshState.manualOverride === "offline_p2p" && styles.btnActive]} onPress={toggleOfflineP2p}>
            <Text style={styles.btnText}>Force P2P</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.btn, meshState.manualOverride === "auto" && styles.btnActive]} onPress={setAutoMode}>
            <Text style={styles.btnText}>Auto</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.btn, styles.btnDanger, meshState.manualOverride === "off" && styles.btnActive]} onPress={forceMeshOff}>
            <Text style={styles.btnText}>Stop Mesh</Text>
          </TouchableOpacity>
        </View>

        <View style={styles.btnRow}>
          <TouchableOpacity style={[styles.btn, styles.btnHighlight, isMicLive && styles.btnActiveMic]} onPressIn={() => setIsMicLive(true)} onPressOut={() => setIsMicLive(false)}>
            <Text style={styles.btnText}>{isMicLive ? "??? MIC LIVE" : "??? HOLD PTT"}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.btn, loopback && styles.btnActive]} onPress={toggleLoopback}>
            <Text style={styles.btnText}>{loopback ? "Loop: ON" : "Loop: OFF"}</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.peerPanel}>
        <Text style={styles.sectionTitle}>Connected Peers ({meshState.peers.length})</Text>
        {meshState.peers.length === 0 ? (
          <Text style={styles.emptyPeers}>No peers in BLE range...</Text>
        ) : (
          <FlatList data={meshState.peers} horizontal keyExtractor={(item) => item.id} renderItem={({ item }) => (
            <View style={styles.peerCard}>
              <Text style={styles.peerName}>{item.name}</Text>
              <Text style={styles.peerRole}>Role: {item.role}</Text>
            </View>
          )} />
        )}
      </View>

      <View style={styles.logHeader}>
        <Text style={styles.sectionTitle}>Live Log ({logs.length})</Text>
        <View style={styles.logActions}>
          <TouchableOpacity style={styles.smallBtn} onPress={handleCopyLogs}><Text style={styles.smallBtnText}>Copy</Text></TouchableOpacity>
          <TouchableOpacity style={styles.smallBtn} onPress={handleClearLogs}><Text style={styles.smallBtnText}>Clear</Text></TouchableOpacity>
        </View>
      </View>

      <FlatList data={logs} keyExtractor={(item) => item.id} renderItem={renderLogItem} style={styles.logWindow} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0d1117" },
  header: { padding: 10, backgroundColor: "#161b22", borderBottomWidth: 1, borderBottomColor: "#30363d" },
  headerTitle: { color: "#58a6ff", fontWeight: "bold", fontSize: 14 },
  subText: { color: "#8b949e", fontSize: 11, marginTop: 2 },
  statusRow: { flexDirection: "row", justifyContent: "space-between", marginTop: 4 },
  statusBadge: { color: "#c9d1d9", fontSize: 11 },
  bold: { fontWeight: "bold", color: "#79c0ff" },
  statusDetail: { color: "#8b949e", fontSize: 10, marginTop: 4, fontStyle: "italic" },
  controlBar: { padding: 6, backgroundColor: "#161b22", borderBottomWidth: 1, borderBottomColor: "#30363d" },
  btnRow: { flexDirection: "row", justifyContent: "space-between", marginBottom: 4 },
  btn: { flex: 1, backgroundColor: "#21262d", paddingVertical: 6, borderRadius: 4, marginHorizontal: 2, alignItems: "center", borderWidth: 1, borderColor: "#30363d" },
  btnActive: { backgroundColor: "#1f6feb", borderColor: "#58a6ff" },
  btnActiveMic: { backgroundColor: "#da3633", borderColor: "#f85149" },
  btnDanger: { backgroundColor: "#3c1e1e" },
  btnHighlight: { flex: 1.5, backgroundColor: "#238636" },
  btnPing: { flex: 1.2, backgroundColor: "#8957e5" },
  btnText: { color: "#f0f6fc", fontSize: 11, fontWeight: "bold" },
  peerPanel: { padding: 6, backgroundColor: "#0d1117", maxHeight: 80, borderBottomWidth: 1, borderBottomColor: "#30363d" },
  sectionTitle: { color: "#8b949e", fontSize: 10, fontWeight: "bold", textTransform: "uppercase" },
  emptyPeers: { color: "#484f58", fontSize: 11, fontStyle: "italic", marginTop: 2 },
  peerCard: { backgroundColor: "#161b22", padding: 4, borderRadius: 4, marginRight: 6, marginTop: 2, borderWidth: 1, borderColor: "#30363d", minWidth: 100 },
  peerName: { color: "#58a6ff", fontWeight: "bold", fontSize: 11 },
  peerRole: { color: "#7ee787", fontSize: 9 },
  logHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 8, paddingVertical: 4, backgroundColor: "#161b22" },
  logActions: { flexDirection: "row" },
  smallBtn: { backgroundColor: "#21262d", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 3, marginLeft: 4 },
  smallBtnText: { color: "#c9d1d9", fontSize: 10 },
  logWindow: { flex: 1, paddingHorizontal: 6, paddingTop: 4 },
  logRow: { flexDirection: "row", marginVertical: 1, flexWrap: "wrap" },
  logTime: { color: "#484f58", fontSize: 10, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", marginRight: 4 },
  logTag: { fontSize: 10, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontWeight: "bold", marginRight: 4 },
  logMsg: { fontSize: 10, fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", flex: 1 },
});

