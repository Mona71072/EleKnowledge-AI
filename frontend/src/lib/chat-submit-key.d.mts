interface ChatKeyDownEvent {
  key: string;
  shiftKey: boolean;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export declare function shouldSubmitChatOnKeyDown(event: ChatKeyDownEvent): boolean;
