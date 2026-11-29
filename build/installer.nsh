; Personalizações do instalador NSIS do Downloads Heaven.
; Adiciona um item de menu de contexto do Explorer ("Baixar com Downloads
; Heaven") para qualquer arquivo/link, entregando o alvo ao app. O app só
; age em alvos suportados (.torrent/.metalink, URLs), ignorando o resto.

!macro customInstall
  WriteRegStr HKCU "Software\Classes\*\shell\DownloadsHeaven" "" "Baixar com Downloads Heaven"
  WriteRegStr HKCU "Software\Classes\*\shell\DownloadsHeaven" "Icon" "$appExe,0"
  WriteRegStr HKCU "Software\Classes\*\shell\DownloadsHeaven\command" "" '"$appExe" "%1"'
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\*\shell\DownloadsHeaven"
!macroend
