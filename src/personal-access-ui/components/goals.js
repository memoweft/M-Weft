globalThis.WeftUiComponents.factories.goals=(core,ui)=>{
    const selected=ui.paintSelectedSession,reset=ui.resetIdentityControls;
    return {
        mountGoals(){},
        openGoals:()=>{ui.openSettings?.('schedules');},
        resetGoalsView:()=>{},
        renderGoals(){},
        paintSelectedSession(...args){return selected(...args);},
        resetIdentityControls(...args){core.resetGoals?.();return reset(...args);},
    };
};
