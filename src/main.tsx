import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import Overlay from "./views/Overlay";
import Border from "./views/Border";
import Chip from "./views/Chip";
import Editor from "./views/editor/Editor";
import "./styles.css";

const label = getCurrentWindow().label;
document.body.dataset.view = label;

function App() {
  switch (label) {
    case "overlay":
      return <Overlay />;
    case "border":
      return <Border />;
    case "chip":
      return <Chip />;
    default:
      return <Editor />;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
