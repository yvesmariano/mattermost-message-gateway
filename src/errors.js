// Error from a Mattermost API call, carrying the HTTP status it returned.
export class MattermostError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
