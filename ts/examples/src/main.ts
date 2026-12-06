import { mount } from "svelte";
import { installChunkRecovery } from "@iris/svelte-ui/chunkRecovery";
import App from "./App.svelte";
import "./index.css";

installChunkRecovery();

mount(App, {
  target: document.getElementById("root")!,
});
